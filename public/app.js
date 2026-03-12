/**
 * DutyRem — app.js (v3)
 * All SMS, storage and scheduling is handled by the backend server.
 * This file only manages UI state and talks to /api/* endpoints.
 */

'use strict';

/* ── API BASE ────────────────────────────────────────────────────────
   Empty string = same origin (works when served by Railway).
   Override here if running frontend separately during dev.          */
const API = '';

/* ── TEMPLATES ──────────────────────────────────────────────────── */
const TEMPLATES = {
  sunday:    `Hi {name}, reminder: you are anchoring {role} this Sunday at 9:00 AM. Please arrive 30 min early. God bless! — DutyRem`,
  wednesday: `Hi {name}, reminder: you are anchoring {role} at Wednesday service (6:00 PM). Please be on time. — DutyRem`,
  special:   `Hi {name}, there is a SPECIAL PROGRAMME this weekend. You are needed as {role}. Contact the pastor. — DutyRem`,
};

/* ── INIT ───────────────────────────────────────────────────────── */
document.addEventListener('DOMContentLoaded', async () => {
  await checkHealth();
  await loadAnchors();
  await loadSchedules();
  await loadLogs();
  updateCharCount();
});

/* ── HEALTH CHECK ────────────────────────────────────────────────── */
async function checkHealth() {
  try {
    const res  = await fetch(`${API}/api/health`);
    const data = await res.json();
    const dbOk = data.db === 'connected';
    const smsOk = data.vonage === 'configured';

    updateApiStatusUI(dbOk && smsOk ? 'ready' : dbOk ? 'partial' : 'error');

    const warn = document.getElementById('config-warning');
    if (dbOk && smsOk) {
      warn.style.display = 'none';
    } else {
      warn.innerHTML = `⚠️ <strong>Server check:</strong> DB: ${data.db} · Vonage: ${data.vonage}. Ensure environment variables are set on Railway.`;
    }
  } catch {
    updateApiStatusUI('error');
  }
}

/* ── NAVIGATION ─────────────────────────────────────────────────── */
function navigate(page, el) {
  document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
  document.querySelectorAll('.nav-item').forEach(n => n.classList.remove('active'));
  document.getElementById('page-' + page).classList.add('active');
  el.classList.add('active');

  // Refresh data when switching pages
  if (page === 'anchors')   loadAnchors();
  if (page === 'schedule')  loadSchedules();
  if (page === 'dashboard') loadLogs();
}

/* ── TOAST ──────────────────────────────────────────────────────── */
function showToast(msg, type = 'success') {
  const t = document.getElementById('toast');
  const icons = { success: '✅', error: '❌', info: 'ℹ️' };
  t.textContent = `${icons[type]} ${msg}`;
  t.className = type === 'success' ? 'show' : `show ${type}`;
  clearTimeout(t._timer);
  t._timer = setTimeout(() => { t.className = ''; }, 3500);
}

/* ── API STATUS ─────────────────────────────────────────────────── */
function updateApiStatusUI(state) {
  const el = document.getElementById('api-status');
  const labels = { ready: '✓ Ready', partial: '⚠ Partial', error: 'Server Error' };
  el.className = `api-status api-status--${state === 'partial' ? 'unconfigured' : state}`;
  el.innerHTML = `<span class="status-dot"></span> ${labels[state] || state}`;
}

/* ══════════════════════════════════════════════════════════════════
   ANCHORS
   ══════════════════════════════════════════════════════════════════ */

/** Fetch all anchors from the database and render the table. */
async function loadAnchors() {
  try {
    const res     = await fetch(`${API}/api/anchors`);
    const anchors = await res.json();
    renderAnchorsTable(anchors);
    rebuildTargetDropdown(anchors);
    document.getElementById('stat-anchors').textContent = anchors.length;
  } catch (e) {
    showToast('Could not load anchors from server', 'error');
  }
}

function renderAnchorsTable(anchors) {
  const tbody = document.getElementById('anchor-table');
  const noMsg = document.getElementById('no-anchors');
  tbody.innerHTML = '';

  if (!anchors.length) {
    noMsg.style.display = '';
    return;
  }
  noMsg.style.display = 'none';

  anchors.forEach(a => {
    const badgeClass = a.status === 'Active' ? 'badge-active' : 'badge-pending';
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>${a.name}</td>
      <td>${a.role || '—'}</td>
      <td style="font-family:'DM Mono',monospace;font-size:.8rem">${a.phone}</td>
      <td>${a.service_day}</td>
      <td><span class="badge ${badgeClass}"><span class="dot"></span> ${a.status}</span></td>
      <td>
        <div class="actions">
          ${a.status === 'Active'
            ? `<button class="btn btn-sm btn-ghost" onclick="sendToOne(${a.id},'${a.name}','${a.phone}')">📱 SMS</button>`
            : ''}
          <button class="btn btn-sm btn-danger" onclick="deleteAnchor(${a.id}, this)">Remove</button>
        </div>
      </td>`;
    tbody.appendChild(tr);
  });
}

function rebuildTargetDropdown(anchors) {
  const sel = document.getElementById('msg-target');
  sel.innerHTML = '<option value="all">All Active Anchors</option>';
  anchors.filter(a => a.status === 'Active').forEach(a => {
    const opt = document.createElement('option');
    opt.value = a.phone;
    opt.textContent = `${a.name} (${a.role || a.phone})`;
    sel.appendChild(opt);
  });
}

async function addAnchor() {
  const body = {
    name:        document.getElementById('anchor-name').value.trim(),
    phone:       document.getElementById('anchor-phone').value.trim().replace(/\D/g,''),
    role:        document.getElementById('anchor-role').value.trim(),
    service_day: document.getElementById('anchor-day').value,
    status:      document.getElementById('anchor-status').value,
  };

  if (!body.name || !body.phone) {
    showToast('Name and Phone are required', 'error'); return;
  }

  try {
    const res  = await fetch(`${API}/api/anchors`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify(body),
    });
    if (res.status === 409) { showToast('That phone number already exists', 'error'); return; }
    if (!res.ok)            { throw new Error(await res.text()); }

    ['anchor-name','anchor-phone','anchor-role'].forEach(id => document.getElementById(id).value = '');
    showToast(`${body.name} saved to database`);
    await loadAnchors();
  } catch (e) {
    showToast(`Error: ${e.message}`, 'error');
  }
}

async function deleteAnchor(id, btn) {
  await fetch(`${API}/api/anchors/${id}`, { method: 'DELETE' });
  btn.closest('tr').remove();
  showToast('Anchor removed', 'info');
  await loadAnchors();
}

/* ══════════════════════════════════════════════════════════════════
   SEND SMS
   ══════════════════════════════════════════════════════════════════ */

async function sendReminders() {
  const target   = document.getElementById('msg-target').value;
  const template = document.getElementById('msg-template').value;
  const text     = document.getElementById('msg-body').value.trim();

  if (!text) { showToast('Message body is empty', 'error'); return; }

  const btn      = document.getElementById('send-btn');
  const progress = document.getElementById('send-progress');
  const fill     = document.getElementById('progress-fill');
  const label    = document.getElementById('progress-label');

  btn.disabled = true;
  progress.classList.remove('hidden');
  fill.style.width  = '30%';
  label.textContent = 'Sending via server…';

  try {
    const res  = await fetch(`${API}/api/send-bulk`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({
        template,
        target_phone: target === 'all' ? undefined : target,
      }),
    });

    const data = await res.json();
    fill.style.width  = '100%';
    label.textContent = `Done — ${data.sent} delivered, ${data.failed} failed`;

    showToast(`${data.sent} SMS sent via Vonage`);
    setTimeout(() => { progress.classList.add('hidden'); fill.style.width = '0%'; }, 3000);
    await loadLogs();
  } catch (e) {
    showToast(`Send failed: ${e.message}`, 'error');
  } finally {
    btn.disabled = false;
  }
}

async function sendToOne(id, name, phone) {
  const template = document.getElementById('msg-template')?.value || 'sunday';
  try {
    const res  = await fetch(`${API}/api/send-bulk`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ template, target_phone: phone }),
    });
    const data = await res.json();
    showToast(data.sent ? `SMS sent to ${name}` : `Failed to send to ${name} — ${data.results?.[0]?.errorText}`,
              data.sent ? 'success' : 'error');
    await loadLogs();
  } catch (e) {
    showToast(`Error: ${e.message}`, 'error');
  }
}

/* ══════════════════════════════════════════════════════════════════
   SCHEDULES
   ══════════════════════════════════════════════════════════════════ */

async function loadSchedules() {
  try {
    const res       = await fetch(`${API}/api/schedules`);
    const schedules = await res.json();
    renderSchedules(schedules);
    updateNextScheduleStat(schedules);
  } catch {
    showToast('Could not load schedules', 'error');
  }
}

function renderSchedules(schedules) {
  const list = document.getElementById('schedule-list');
  list.innerHTML = '';

  if (!schedules.length) {
    list.innerHTML = '<p class="empty-state">No schedules yet. Add one above.</p>';
    return;
  }

  const dayNames = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
  schedules.forEach(s => {
    const div = document.createElement('div');
    div.className = 'schedule-row';
    div.id = `sched-${s.id}`;

    // Convert UTC send_time to local time for display
    const [utcH, utcM] = s.send_time.split(':').map(Number);
    const localTime = new Date();
    localTime.setUTCHours(utcH, utcM, 0, 0);
    const displayTime = localTime.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

    div.innerHTML = `
      <div>
        <div class="schedule-name">${s.label}</div>
        <div class="schedule-meta">${s.template} · Every ${dayNames[s.day_of_week]} · ${displayTime} local</div>
      </div>
      <div class="schedule-time">${s.send_time} UTC</div>
      <div><span class="badge ${s.active ? 'badge-active' : 'badge-paused'}" id="sched-badge-${s.id}">
        <span class="dot"></span> ${s.active ? 'Active' : 'Paused'}
      </span></div>
      <div class="actions">
        <button class="btn btn-sm btn-ghost" onclick="toggleSchedule(${s.id}, ${!s.active})">
          ${s.active ? 'Pause' : 'Resume'}
        </button>
        <button class="btn btn-sm btn-danger" onclick="deleteSchedule(${s.id})">Remove</button>
      </div>`;
    list.appendChild(div);
  });
}

async function addSchedule() {
  const label      = document.getElementById('sched-label').value.trim();
  const template   = document.getElementById('sched-template').value;
  const dayOfWeek  = parseInt(document.getElementById('sched-day').value);
  const localTime  = document.getElementById('sched-time').value;  // "HH:MM" local

  if (!label || !localTime) { showToast('Label and time are required', 'error'); return; }

  // Convert local HH:MM to UTC HH:MM for storage
  const [lh, lm] = localTime.split(':').map(Number);
  const d = new Date();
  d.setHours(lh, lm, 0, 0);
  const utcTime = `${String(d.getUTCHours()).padStart(2,'0')}:${String(d.getUTCMinutes()).padStart(2,'0')}`;

  // Adjust day_of_week for UTC offset
  const localDay = dayOfWeek;
  const utcDay   = (localDay + (d.getUTCDay() - d.getDay() + 7)) % 7;

  try {
    const res = await fetch(`${API}/api/schedules`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ label, template, day_of_week: utcDay, send_time: utcTime }),
    });
    if (!res.ok) throw new Error(await res.text());
    document.getElementById('sched-label').value = '';
    showToast(`Schedule "${label}" saved — server will run it automatically`);
    await loadSchedules();
  } catch (e) {
    showToast(`Error: ${e.message}`, 'error');
  }
}

async function toggleSchedule(id, active) {
  await fetch(`${API}/api/schedules/${id}`, {
    method:  'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body:    JSON.stringify({ active }),
  });
  await loadSchedules();
}

async function deleteSchedule(id) {
  await fetch(`${API}/api/schedules/${id}`, { method: 'DELETE' });
  showToast('Schedule removed', 'info');
  await loadSchedules();
}

function updateNextScheduleStat(schedules) {
  const dayNames = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
  const active   = (schedules || []).filter(s => s.active);
  const el       = document.getElementById('stat-next');
  const sub      = document.getElementById('stat-next-sub');

  if (!active.length) {
    el.textContent  = '—';
    sub.textContent = 'No active schedule';
    return;
  }
  el.textContent  = `${dayNames[active[0].day_of_week]} ${active[0].send_time} UTC`;
  sub.textContent = active[0].label;
}

/* ══════════════════════════════════════════════════════════════════
   SEND LOG
   ══════════════════════════════════════════════════════════════════ */
async function loadLogs() {
  try {
    const res  = await fetch(`${API}/api/logs?limit=20`);
    const logs = await res.json();
    renderLogs(logs);

    const sent   = logs.filter(l => l.status === 'delivered').length;
    const failed = logs.filter(l => l.status === 'failed').length;
    document.getElementById('stat-sent').textContent   = sent;
    document.getElementById('stat-failed').textContent = failed;
  } catch {}
}

function renderLogs(logs) {
  const tbody = document.getElementById('send-log');
  tbody.innerHTML = '';

  if (!logs.length) {
    tbody.innerHTML = `<tr><td colspan="5" style="text-align:center;color:var(--muted);padding:2rem">No messages sent yet.</td></tr>`;
    return;
  }

  logs.forEach(l => {
    const badge = l.status === 'delivered'
      ? `<span class="badge badge-active"><span class="dot"></span> Delivered</span>`
      : `<span class="badge badge-failed"><span class="dot"></span> Failed</span>`;
    const time = new Date(l.sent_at).toLocaleString([], { weekday:'short', month:'short', day:'numeric', hour:'2-digit', minute:'2-digit' });
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>${l.anchor_name || '—'}</td>
      <td style="font-family:'DM Mono',monospace;font-size:.78rem">${l.phone}</td>
      <td style="color:var(--muted);font-size:.8rem">${(l.message || '').substring(0,60)}…</td>
      <td style="font-size:.8rem">${time}</td>
      <td>${badge} <span style="font-family:'DM Mono',monospace;font-size:.72rem;color:var(--muted)">${l.vonage_id || l.error_text || ''}</span></td>`;
    tbody.appendChild(tr);
  });
}

/* ══════════════════════════════════════════════════════════════════
   TEMPLATES & PREVIEW
   ══════════════════════════════════════════════════════════════════ */
function applyTemplate() {
  const key = document.getElementById('msg-template').value;
  if (TEMPLATES[key]) {
    document.getElementById('msg-body').value = TEMPLATES[key];
    updateCharCount();
  }
}

function loadTemplate(key) {
  document.getElementById('msg-template').value = key;
  document.getElementById('msg-body').value = TEMPLATES[key] || '';
  updateCharCount();
  showToast(`Template loaded`);
}

function updateCharCount() {
  const ta  = document.getElementById('msg-body');
  const len = ta?.value.length || 0;
  const span = document.getElementById('char-count');
  const ctr  = document.querySelector('.char-counter');
  if (span) span.textContent = len;
  if (ctr)  ctr.className = len > 150 ? 'char-counter over' : len > 130 ? 'char-counter warn' : 'char-counter';
}

function previewSMS() {
  const body = document.getElementById('msg-body').value;
  document.getElementById('modal-preview-text').textContent = body
    .replace(/\{name\}/g,'Anchor Name').replace(/\{role\}/g,'Program Role').replace(/\{day\}/g,'Sunday').replace(/\{time\}/g,'9:00 AM');
  document.getElementById('modal-meta').textContent = `Sent via server → Vonage → anchor's phone · ${body.length} chars`;
  document.getElementById('modal-overlay').classList.remove('hidden');
}

function closeModal() {
  document.getElementById('modal-overlay').classList.add('hidden');
}

/* ══════════════════════════════════════════════════════════════════
   FREQUENCY
   ══════════════════════════════════════════════════════════════════ */
function setFreq(el, label) {
  document.querySelectorAll('.freq-option').forEach(o => o.classList.remove('selected'));
  el.classList.add('selected');
  showToast(`Frequency set to ${label}`);
}

function saveFreq() { showToast('Frequency preference saved'); }
