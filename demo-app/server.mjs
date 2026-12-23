#!/usr/bin/env node
/**
 * AssertGate Demo App — zero-dependency Expense Tracker web app.
 *
 * Designed to let anyone test the full 2-layer AI QA loop in 5 minutes:
 * - Login via sessionStorage (works with tab() and workstation() concurrency)
 * - Keyup-only search filter (demonstrates type() vs fill() + lessons.yaml)
 * - Native confirm() dialog on Approve (demonstrates expectDialog('accept'))
 * - CSV export download (demonstrates rendered download preview)
 * - Read-only JSON API at /api/expenses and /api/version (demonstrates api_get)
 * - One intentional bug: "Total Approved" truncates cents via Math.floor() per item!
 */
import http from 'node:http'
import { fileURLToPath } from 'node:url'

const USERS = {
  analyst: { password: 'demo123', role: 'Analyst', displayName: 'Alex Analyst' },
  approver: { password: 'demo123', role: 'Approver', displayName: 'Jordan Approver' },
}

function initialExpenses() {
  return [
    { id: 1, title: 'Conference Ticket', amount: 450.0, status: 'pending', receipt: null },
    { id: 2, title: 'Keyboard Replacement', amount: 129.9, status: 'approved', receipt: null },
    { id: 3, title: 'Train Fare', amount: 68.5, status: 'pending', receipt: null },
  ]
}

function renderHtml() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Expense Demo — AssertGate Sandbox</title>
  <style>
    * { box-sizing: border-box; }
    body { font-family: system-ui, -apple-system, sans-serif; margin: 0; background: #f8fafc; color: #0f172a; }
    header { background: #1e293b; color: #fff; padding: 14px 24px; display: flex; justify-content: space-between; align-items: center; }
    main { max-width: 900px; margin: 24px auto; padding: 0 16px; }
    .card { background: #fff; border: 1px solid #e2e8f0; border-radius: 8px; padding: 20px; margin-bottom: 16px; }
    .row { display: flex; gap: 12px; align-items: center; flex-wrap: wrap; }
    input, button { padding: 8px 12px; border-radius: 6px; border: 1px solid #cbd5e1; font-size: 14px; }
    button { background: #2563eb; color: #fff; border: none; cursor: pointer; }
    button.secondary { background: #475569; }
    button.approve { background: #16a34a; }
    table { width: 100%; border-collapse: collapse; margin-top: 12px; }
    th, td { border-bottom: 1px solid #e2e8f0; padding: 10px 8px; text-align: left; }
    .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 12px; font-weight: 600; }
    .badge.approved { background: #dcfce7; color: #166534; }
    .badge.pending { background: #fef9c3; color: #854d0e; }
    .error { color: #b91c1c; font-weight: 600; }
    .summary { font-size: 16px; font-weight: 600; background: #eff6ff; padding: 10px 14px; border-radius: 6px; }
    .hidden { display: none; }
  </style>
</head>
<body>
  <header>
    <div><strong>Expense Demo</strong> <small id="build-tag">v1.2.0-demo</small></div>
    <div id="user-banner">Not signed in</div>
  </header>
  <main>
    <section id="login-view" class="card">
      <h1>Sign In</h1>
      <p>Demo accounts: <code>analyst / demo123</code> or <code>approver / demo123</code></p>
      <form id="login-form" class="row">
        <input id="username" name="username" placeholder="Username" aria-label="Username" />
        <input id="password" name="password" type="password" placeholder="Password" aria-label="Password" />
        <button type="submit">Sign In</button>
      </form>
      <p id="login-error" class="error hidden"></p>
    </section>

    <section id="app-view" class="hidden">
      <div class="card row" style="justify-content: space-between;">
        <div>
          <h1 style="margin:0;">Expenses</h1>
          <div id="welcome-msg" style="color:#475569;margin-top:4px;"></div>
        </div>
        <div class="summary" id="total-approved">Total Approved: $0.00</div>
        <div class="row">
          <a href="/api/expenses.csv" download="expenses.csv"><button type="button" class="secondary">Export CSV</button></a>
          <button type="button" id="logout-btn" class="secondary">Sign Out</button>
        </div>
      </div>

      <div class="card">
        <h2>New Expense</h2>
        <form id="create-form" class="row">
          <input id="expense-title" placeholder="Title" aria-label="Expense Title" />
          <input id="expense-amount" placeholder="Amount (e.g. 24.50)" aria-label="Expense Amount" />
          <input id="expense-receipt" type="file" aria-label="Receipt File" />
          <button type="submit">Add Expense</button>
        </form>
        <p id="form-error" class="error hidden"></p>
      </div>

      <div class="card">
        <div class="row" style="justify-content: space-between;">
          <h2 style="margin:0;">Expense List</h2>
          <input id="search" placeholder="Filter by title..." aria-label="Filter expenses" />
        </div>
        <table>
          <thead>
            <tr><th>ID</th><th>Title</th><th>Amount</th><th>Status</th><th>Receipt</th><th>Action</th></tr>
          </thead>
          <tbody id="expense-rows"></tbody>
        </table>
      </div>
    </section>
  </main>

  <script>
    let expenses = [];
    let filterText = '';

    function getUser() {
      try { return JSON.parse(sessionStorage.getItem('demo_user') || 'null'); } catch { return null; }
    }

    async function loadExpenses() {
      const res = await fetch('/api/expenses');
      const data = await res.json();
      expenses = data.items || [];
      render();
    }

    function render() {
      const user = getUser();
      const loginView = document.getElementById('login-view');
      const appView = document.getElementById('app-view');
      const banner = document.getElementById('user-banner');

      if (!user) {
        loginView.classList.remove('hidden');
        appView.classList.add('hidden');
        banner.textContent = 'Not signed in';
        return;
      }

      loginView.classList.add('hidden');
      appView.classList.remove('hidden');
      banner.textContent = user.displayName + ' (' + user.role + ')';
      document.getElementById('welcome-msg').textContent = 'Welcome, ' + user.displayName;

      // INTENTIONAL DEMO DEFECT: truncates each approved item with Math.floor() instead of exact cents!
      const approvedTotal = expenses
        .filter((e) => e.status === 'approved')
        .reduce((sum, e) => sum + Math.floor(Number(e.amount)), 0);
      document.getElementById('total-approved').textContent = 'Total Approved: $' + approvedTotal.toFixed(2);

      const visible = expenses.filter((e) =>
        !filterText || e.title.toLowerCase().includes(filterText.toLowerCase())
      );

      const tbody = document.getElementById('expense-rows');
      tbody.innerHTML = '';
      for (const item of visible) {
        const tr = document.createElement('tr');
        tr.dataset.expenseId = String(item.id);
        tr.innerHTML =
          '<td>#' + item.id + '</td>' +
          '<td>' + item.title + '</td>' +
          '<td>$' + Number(item.amount).toFixed(2) + '</td>' +
          '<td><span class="badge ' + item.status + '">' + item.status + '</span></td>' +
          '<td>' + (item.receipt || '—') + '</td>' +
          '<td></td>';
        const actionCell = tr.lastElementChild;
        if (item.status === 'pending') {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'approve';
          btn.textContent = 'Approve';
          btn.addEventListener('click', async () => {
            if (!window.confirm('Approve "' + item.title + '" for $' + Number(item.amount).toFixed(2) + '?')) return;
            await fetch('/api/expenses/' + item.id + '/approve', { method: 'POST' });
            await loadExpenses();
          });
          actionCell.appendChild(btn);
        } else {
          actionCell.textContent = 'Completed';
        }
        tbody.appendChild(tr);
      }
    }

    document.getElementById('login-form').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const username = document.getElementById('username').value.trim();
      const password = document.getElementById('password').value;
      const errEl = document.getElementById('login-error');
      const res = await fetch('/api/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username, password }),
      });
      if (!res.ok) {
        errEl.textContent = 'Invalid username or password.';
        errEl.classList.remove('hidden');
        return;
      }
      const user = await res.json();
      errEl.classList.add('hidden');
      sessionStorage.setItem('demo_user', JSON.stringify(user));
      history.replaceState(null, '', '/expenses');
      await loadExpenses();
    });

    document.getElementById('logout-btn').addEventListener('click', () => {
      sessionStorage.removeItem('demo_user');
      history.replaceState(null, '', '/');
      render();
    });

    document.getElementById('create-form').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const title = document.getElementById('expense-title').value.trim();
      const rawAmount = document.getElementById('expense-amount').value.trim();
      const amount = Number(rawAmount);
      const fileInput = document.getElementById('expense-receipt');
      const receipt = fileInput.files?.[0]?.name || null;
      const errEl = document.getElementById('form-error');

      if (!title || !Number.isFinite(amount) || amount <= 0) {
        errEl.textContent = 'Please enter a title and a positive amount.';
        errEl.classList.remove('hidden');
        return;
      }
      errEl.classList.add('hidden');
      await fetch('/api/expenses', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title, amount, receipt }),
      });
      document.getElementById('expense-title').value = '';
      document.getElementById('expense-amount').value = '';
      fileInput.value = '';
      await loadExpenses();
    });

    // Intentionally listens to keyup only so type() vs fill() matters
    document.getElementById('search').addEventListener('keyup', (ev) => {
      filterText = ev.target.value;
      render();
    });

    if (getUser()) {
      loadExpenses();
    } else {
      render();
    }
  </script>
</body>
</html>`
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = ''
    req.on('data', (chunk) => { raw += chunk })
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}) } catch (e) { reject(e) }
    })
    req.on('error', reject)
  })
}

export function createDemoServer() {
  let expenses = initialExpenses()
  let nextId = 4

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')

    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/expenses')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(renderHtml())
      return
    }

    if (req.method === 'GET' && url.pathname === '/api/version') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ app: 'expense-demo', version: '1.2.0-demo' }))
      return
    }

    if (req.method === 'POST' && url.pathname === '/api/login') {
      const { username, password } = await readJsonBody(req)
      const user = USERS[username]
      if (!user || user.password !== password) {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'Invalid credentials' }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ username, role: user.role, displayName: user.displayName }))
      return
    }

    if (req.method === 'GET' && url.pathname === '/api/expenses') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ items: expenses }))
      return
    }

    if (req.method === 'GET' && url.pathname === '/api/expenses.csv') {
      const csv = [
        'id,title,amount,status',
        ...expenses.map((e) => `${e.id},"${e.title.replace(/"/g, '""')}",${Number(e.amount).toFixed(2)},${e.status}`),
      ].join('\r\n')
      res.writeHead(200, {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': 'attachment; filename="expenses.csv"',
      })
      res.end(csv)
      return
    }

    if (req.method === 'POST' && url.pathname === '/api/expenses') {
      const body = await readJsonBody(req)
      const item = {
        id: nextId++,
        title: String(body.title ?? '').trim(),
        amount: Number(body.amount),
        status: 'pending',
        receipt: body.receipt ? String(body.receipt) : null,
      }
      expenses.push(item)
      res.writeHead(201, { 'content-type': 'application/json' })
      res.end(JSON.stringify(item))
      return
    }

    const approveMatch = url.pathname.match(/^\/api\/expenses\/(\d+)\/approve$/)
    if (req.method === 'POST' && approveMatch) {
      const id = Number(approveMatch[1])
      const found = expenses.find((e) => e.id === id)
      if (!found) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'Not found' }))
        return
      }
      found.status = 'approved'
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(found))
      return
    }

    if (req.method === 'POST' && url.pathname === '/api/reset') {
      expenses = initialExpenses()
      nextId = 4
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ reset: true }))
      return
    }

    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'Not found' }))
  })

  return server
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const port = Number(process.env.PORT ?? 4173)
  const server = createDemoServer()
  server.listen(port, '127.0.0.1', () => {
    console.log(`AssertGate demo app listening at http://127.0.0.1:${port}`)
  })
}
