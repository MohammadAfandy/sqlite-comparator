let db1Data = null;
let db2Data = null;
let SQL = null;

// Initialize sql.js via CDN WebAssembly
initSqlJs({
  locateFile: file => `https://cdnjs.cloudflare.com/ajax/libs/sql.js/1.10.2/${file}`
}).then(function (sqlGen) {
  SQL = sqlGen;
  console.log("SQL.js initialized successfully.");
}).catch(err => {
  console.error("Failed to load SQL.js:", err);
});

document.addEventListener('DOMContentLoaded', () => {
  setupFileUpload('file-db-1', 'upload-db-1', 'drop-area-1', (data, name) => { 
    db1Data = data; 
    checkReady(); 
  });
  
  setupFileUpload('file-db-2', 'upload-db-2', 'drop-area-2', (data, name) => { 
    db2Data = data; 
    checkReady(); 
  });
  
  document.getElementById('compare-btn').addEventListener('click', performComparison);
});

function setupFileUpload(inputId, cardId, dropAreaId, callback) {
  const input = document.getElementById(inputId);
  const card = document.getElementById(cardId);
  const dropArea = document.getElementById(dropAreaId);
  const statusLine = document.querySelector(`#${cardId} .file-status`);
  
  // File Dialog
  input.addEventListener('change', (e) => handleFile(e.target.files[0]));

  // Drag and Drop
  dropArea.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropArea.classList.add('drag-over');
  });
  
  dropArea.addEventListener('dragleave', (e) => {
    e.preventDefault();
    dropArea.classList.remove('drag-over');
  });

  dropArea.addEventListener('drop', (e) => {
    e.preventDefault();
    dropArea.classList.remove('drag-over');
    if (e.dataTransfer.files.length) {
      handleFile(e.dataTransfer.files[0]);
    }
  });

  function handleFile(file) {
    if (file) {
      statusLine.textContent = file.name;
      card.classList.add('loaded');
      const reader = new FileReader();
      reader.onload = function() {
        callback(new Uint8Array(reader.result), file.name);
      };
      reader.readAsArrayBuffer(file);
    }
  }
}

function checkReady() {
  const btn = document.getElementById('compare-btn');
  if (db1Data && db2Data && SQL) {
    btn.disabled = false;
  }
}

function getDbMetadata(dbBuffer, label) {
  const db = new SQL.Database(dbBuffer);
  const metadata = { tables: {} };
  
  try {
    const tables = [];
    const stmt = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'");
    while (stmt.step()) {
      tables.push(stmt.getAsObject().name);
    }
    stmt.free();

    for (const table of tables) {
      // 1. Get Columns
      const cols = {};
      const colStmt = db.prepare(`PRAGMA table_info("${table}")`);
      while (colStmt.step()) {
        const obj = colStmt.getAsObject();
        // Fallback for empty type
        cols[obj.name] = { type: obj.type || 'BLOB/NONE' }; 
      }
      colStmt.free();

      // 2. Get Indexes
      const indexes = {};
      const idxStmt = db.prepare(`PRAGMA index_list("${table}")`);
      while (idxStmt.step()) {
        const idxObj = idxStmt.getAsObject();
        const icStmt = db.prepare(`PRAGMA index_info("${idxObj.name}")`);
        const idxCols = [];
        while (icStmt.step()) {
          idxCols.push(icStmt.getAsObject().name);
        }
        icStmt.free();
        indexes[idxObj.name] = { columns: idxCols };
      }
      idxStmt.free();

      // 3. Get Row Count
      let count = 0;
      try {
        const cntStmt = db.prepare(`SELECT COUNT(*) as cnt FROM "${table}"`);
        if (cntStmt.step()) {
          count = cntStmt.getAsObject().cnt;
        }
        cntStmt.free();
      } catch(e) {
        console.warn(`Could not count rows for ${table}:`, e);
      }

      metadata.tables[table] = {
        columns: cols,
        indexes: indexes,
        count: count
      };
    }
  } catch (error) {
    console.error(`Error querying ${label} database:`, error);
  } finally {
    db.close();
  }
  
  return metadata;
}

function performComparison() {
  const btn = document.getElementById('compare-btn');
  const btnText = btn.querySelector('.btn-text');
  const loader = btn.querySelector('.loader');
  
  btnText.classList.add('hidden');
  loader.classList.remove('hidden');
  btn.disabled = true;

  // Let UI update
  setTimeout(() => {
    try {
      const metaA = getDbMetadata(db1Data, 'DB A');
      const metaB = getDbMetadata(db2Data, 'DB B');
      
      const diffs = computeDiffs(metaA, metaB);
      renderResults(diffs, metaA, metaB);
    } catch(err) {
      alert("Error analyzing databases: " + err.message);
    } finally {
      btnText.classList.remove('hidden');
      loader.classList.add('hidden');
      btn.disabled = false;
    }
  }, 100);
}

function computeDiffs(metaA, metaB) {
  const diffs = [];
  const allTables = new Set([...Object.keys(metaA.tables), ...Object.keys(metaB.tables)]);

  for (const table of allTables) {
    const tableA = metaA.tables[table];
    const tableB = metaB.tables[table];

    if (!tableA) {
      diffs.push({ type: 'table', table, issue: 'Missing in DB A (Present in B)', meta: { b: 'Yes' } });
      continue;
    }
    if (!tableB) {
      diffs.push({ type: 'table', table, issue: 'Missing in DB B (Present in A)', meta: { a: 'Yes' } });
      continue;
    }

    // Both tables exist -> check columns
    const allCols = new Set([...Object.keys(tableA.columns), ...Object.keys(tableB.columns)]);
    for (const col of allCols) {
      const colA = tableA.columns[col];
      const colB = tableB.columns[col];

      if (!colA) {
        diffs.push({ type: 'column', table, component: col, issue: 'Column missing in DB A', meta: { b: 'Exists' } });
      } else if (!colB) {
        diffs.push({ type: 'column', table, component: col, issue: 'Column missing in DB B', meta: { a: 'Exists' } });
      } else if (colA.type !== colB.type) {
        diffs.push({ type: 'column_type', table, component: col, issue: 'Data Type mismatch', meta: { a: colA.type, b: colB.type } });
      }
    }

    // Check Indexes
    const allIdx = new Set([...Object.keys(tableA.indexes), ...Object.keys(tableB.indexes)]);
    for (const idx of allIdx) {
      // ignore sqlite auto indexes if any leak through
      if(idx.startsWith('sqlite_autoindex')) continue;

      const idxA = tableA.indexes[idx];
      const idxB = tableB.indexes[idx];

      if (!idxA) {
        diffs.push({ type: 'index', table, component: idx, issue: 'Index missing in DB A', meta: { b: 'Exists' } });
      } else if (!idxB) {
        diffs.push({ type: 'index', table, component: idx, issue: 'Index missing in DB B', meta: { a: 'Exists' } });
      } else {
        const colsA = idxA.columns.join(',');
        const colsB = idxB.columns.join(',');
        if (colsA !== colsB) {
          diffs.push({ type: 'index_mismatch', table, component: idx, issue: 'Index columns vary', meta: { a: colsA || 'None', b: colsB || 'None' } });
        }
      }
    }

    // Check Count
    if (tableA.count !== tableB.count) {
      diffs.push({ type: 'row_count', table, issue: 'Row count differs', meta: { a: tableA.count.toString(), b: tableB.count.toString() } });
    }
  }

  return diffs;
}

function renderResults(diffs, metaA, metaB) {
  const container = document.getElementById('results-content');
  const section = document.getElementById('results');
  document.getElementById('diff-count').textContent = diffs.length;
  
  section.classList.remove('hidden');
  container.innerHTML = '';

  if (diffs.length === 0) {
    container.innerHTML = `
      <div class="no-diff">
        <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"></path>
          <polyline points="22 4 12 14.01 9 11.01"></polyline>
        </svg>
        <h3>Schemas match perfectly!</h3>
        <p>No differences found in tables, columns, types, indexes, or row counts.</p>
      </div>`;
    return;
  }

  // Group diffs by table
  const grouped = diffs.reduce((acc, diff) => {
    if(!acc[diff.table]) acc[diff.table] = [];
    acc[diff.table].push(diff);
    return acc;
  }, {});

  for (const [table, tableDiffs] of Object.entries(grouped)) {
    const tableDiv = document.createElement('div');
    tableDiv.className = 'diff-card';

    const tMetaA = metaA.tables[table];
    const tMetaB = metaB.tables[table];

    // Build Table Summary Info
    let infoA = tMetaA ? `${Object.keys(tMetaA.columns).length} cols, ${tMetaA.count} rows` : 'Missing';
    let infoB = tMetaB ? `${Object.keys(tMetaB.columns).length} cols, ${tMetaB.count} rows` : 'Missing';

    // Header
    const header = document.createElement('div');
    header.className = 'diff-header';
    header.style.flexDirection = 'column';
    header.style.alignItems = 'flex-start';
    header.style.gap = '0.5rem';
    
    header.innerHTML = `
      <div style="display:flex; width: 100%; justify-content: space-between; align-items: center;">
        <div style="display:flex; align-items:center; gap: 0.75rem;">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="var(--accent-primary)" stroke-width="2"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"></rect><line x1="3" y1="9" x2="21" y2="9"></line><line x1="9" y1="21" x2="9" y2="9"></line></svg>
          Table: ${table}
        </div>
        <span class="badge">${tableDiffs.length} issues</span>
      </div>
      <div style="display:flex; width: 100%; gap: 1rem; font-size: 0.85rem; color: var(--text-secondary); margin-top: 0.25rem;">
        <div style="background:rgba(255,255,255,0.05); padding:4px 8px; border-radius:4px; flex:1">
          <strong style="color:#93c5fd">DB A:</strong> ${infoA}
        </div>
        <div style="background:rgba(255,255,255,0.05); padding:4px 8px; border-radius:4px; flex:1">
          <strong style="color:#6ee7b7">DB B:</strong> ${infoB}
        </div>
      </div>
    `;
    tableDiv.appendChild(header);

    const body = document.createElement('div');
    body.className = 'diff-body';

    tableDiffs.forEach((diff, index) => {
      const item = document.createElement('div');
      item.className = 'diff-item';

      const safeTable = table.replace(/[^a-zA-Z0-9]/g, '_');
      const checkboxId = `chk-${safeTable}-${index}`;

      let description = `<div style="display:flex; align-items:flex-start; gap:0.75rem;">
        <input type="checkbox" id="${checkboxId}" class="issue-checkbox" style="margin-top:0.3rem; cursor:pointer;" onclick="this.closest('.diff-item').classList.toggle('resolved', this.checked)">
        <label for="${checkboxId}" style="cursor:pointer; user-select:none;">
          <strong>${diff.issue}</strong>`;
      
      if (diff.component) description += ` &middot; <span style="color:#e2e8f0">${diff.component}</span>`;
      
      description += `</label></div>`;

      let rightSide = '';
      if (diff.meta) {
        if(diff.meta.a && diff.meta.b) {
            rightSide = `
              <div class="diff-values">
                <div title="DB A"><span class="badge" style="background:rgba(96, 165, 250, 0.2); color:#93c5fd">A</span> <span class="value-box">${diff.meta.a}</span></div>
                <div title="DB B"><span class="badge" style="background:rgba(52, 211, 153, 0.2); color:#6ee7b7">B</span> <span class="value-box">${diff.meta.b}</span></div>
              </div>
            `;
        } else if(diff.meta.a) {
             rightSide = `<span class="status-badge status-missing-b">Only in DB A</span>`;
        } else if(diff.meta.b) {
             rightSide = `<span class="status-badge status-missing-a">Only in DB B</span>`;
        }
      }

      item.innerHTML = `
        <div class="diff-label">${description}</div>
        ${rightSide}
      `;
      body.appendChild(item);
    });

    tableDiv.appendChild(body);
    container.appendChild(tableDiv);
  }
}
