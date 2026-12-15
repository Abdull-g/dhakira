// Dhakira Dashboard

// ─── State ───────────────────────────────────────────────────────────────────

const state = {
  turns: [],
  turnsRevision: 0,
  currentPage: 'conversations',
  selectedTurn: null,
  profileContent: '',
  status: null,
  statusRefreshFailed: false,
  searchQuery: '',
  searchResults: null,
  searchTimer: null,
  searchRevision: 0,
  modalReturnFocus: null,
  lifecycleDetail: null,
  lifecyclePreview: null,
  lifecycleAction: null,
  ownerOperation: null,
  policy: null,
  policyObservation: 'unchecked',
  policyEpoch: 0,
  policyBusy: false,
  ownerRevision: 0,
  recoveryOperation: null,
  recoveryRevision: 0,
  recoveryBusy: false,
  contextRevision: 0,
  contextController: null,
  privacy: null,
  privacyPreview: null,
  privacyOperation: null,
  privacyEpoch: 0,
  privacyBusy: false,
  privacyReturnFocus: 'incognito-toggle',
  captureSelection: null,
  captureSelectionEpoch: 0,
  recordEpoch: 0,
  recordDraft: null,
  recordEvent: null,
  recordBusy: false,
  recordInspected: false,
  recordStorageBlocked: false,
}

// ─── API ─────────────────────────────────────────────────────────────────────

async function api(method, path, body, options = {}) {
  // X-Dhakira-Client: the daemon rejects mutating requests without it (CSRF guard).
  const opts = {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Dhakira-Client': 'dashboard' },
    signal: options.signal,
  }
  if (body !== undefined) opts.body = JSON.stringify(body)
  const res = await fetch(path, opts)
  const data = await res.json()
  if (!res.ok) {
    const error = new Error(data.error || `HTTP ${res.status}`)
    error.code = typeof data.code === 'string' ? data.code : null
    error.status = res.status
    throw error
  }
  options.onResponse?.(res)
  return data
}

// ─── Toast ───────────────────────────────────────────────────────────────────

let toastTimer = null

function showToast(msg, type = '') {
  const el = document.getElementById('toast')
  el.textContent = msg
  el.className = `toast${type ? ` ${type}` : ''}`
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    el.classList.add('hidden')
  }, 3000)
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function formatRelativeTime(iso) {
  if (!iso || iso === 'null') return 'never'
  try {
    const diff = Date.now() - new Date(iso).getTime()
    const minutes = Math.floor(diff / 60000)
    if (minutes < 1) return 'just now'
    if (minutes < 60) return `${minutes}m ago`
    const hours = Math.floor(minutes / 60)
    if (hours < 24) return `${hours}h ago`
    const days = Math.floor(hours / 24)
    if (days < 30) return `${days}d ago`
    const months = Math.floor(days / 30)
    return `${months}mo ago`
  } catch {
    return iso
  }
}

function formatDate(iso) {
  if (!iso || iso === 'null') return '—'
  try {
    return new Date(iso).toLocaleDateString(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    })
  } catch {
    return iso
  }
}

function formatDateTime(iso) {
  if (!iso || iso === 'null') return 'never'
  try {
    return new Date(iso).toLocaleString(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    })
  } catch {
    return iso
  }
}

function formatRelative(iso) {
  return formatRelativeTime(iso)
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function truncate(str, len) {
  if (!str) return ''
  return str.length > len ? str.slice(0, len).trimEnd() + '…' : str
}

/** Escape text then wrap query matches in <mark class="hl">. */
function highlightText(text, query) {
  const escaped = escapeHtml(text)
  if (!query) return escaped
  const safe = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return escaped.replace(new RegExp(safe, 'gi'), '<mark class="hl">$&</mark>')
}

function toolBadge(tool) {
  const toolLower = (tool || '').toLowerCase()
  let cls = 'other'
  if (toolLower.includes('claude')) cls = 'claude'
  else if (toolLower.includes('cursor')) cls = 'cursor'
  else if (toolLower.includes('openai') || toolLower.includes('gpt') || toolLower.includes('codex'))
    cls = 'openai'
  return `<span class="badge badge-tool badge-tool-${cls}">${escapeHtml(truncate(tool || 'unknown', 16))}</span>`
}

// ─── Date grouping ────────────────────────────────────────────────────────────

function getDateGroupLabel(iso) {
  if (!iso || iso === 'null') return 'Unknown'
  try {
    const d = new Date(iso)
    const now = new Date()
    const todayMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate())
    const dMidnight = new Date(d.getFullYear(), d.getMonth(), d.getDate())
    const diffDays = Math.round((todayMidnight - dMidnight) / 86400000)

    if (diffDays === 0) return 'Today'
    if (diffDays === 1) return 'Yesterday'
    if (diffDays < 7) return d.toLocaleDateString(undefined, { weekday: 'long' })
    if (diffDays < 365) return d.toLocaleDateString(undefined, { month: 'long', day: 'numeric' })
    return d.toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: 'numeric' })
  } catch {
    return 'Unknown'
  }
}

function groupTurnsByDate(turns) {
  const groups = []
  const seen = new Map()
  for (const turn of turns) {
    const label = getDateGroupLabel(turn.timestamp)
    if (!seen.has(label)) {
      const group = { label, turns: [] }
      seen.set(label, group)
      groups.push(group)
    }
    seen.get(label).turns.push(turn)
  }
  return groups
}

// ─── Navigation ───────────────────────────────────────────────────────────────

function navigateTo(page) {
  state.currentPage = page
  document.querySelectorAll('.nav-item').forEach((el) => {
    el.classList.toggle('active', el.dataset.page === page)
    if (el.dataset.page === page) el.setAttribute('aria-current', 'page')
    else el.removeAttribute('aria-current')
  })
  document.querySelectorAll('.page').forEach((el) => {
    el.classList.toggle('active', el.id === `page-${page}`)
  })
  if (page === 'conversations') loadTurns()
  if (page === 'profile') loadProfile()
  if (page === 'settings') {
    loadSettings()
    loadPolicy()
  }
  document.querySelector(`#page-${page} h1`)?.focus()
}

// ─── Conversations ────────────────────────────────────────────────────────────

function captureLabel(turn) {
  switch (turn.capture?.state) {
    case 'verified_complete':
      return 'Capture verified'
    case 'pending':
      return 'Capture pending'
    case 'corrupt':
      return 'Capture evidence corrupt'
    case 'legacy_unknown':
      return 'Legacy capture unknown'
    default:
      return 'Capture unverified'
  }
}

async function loadTurns() {
  const revision = ++state.turnsRevision
  const notice = document.getElementById('capture-inspection-notice')
  notice.textContent = 'Checking retained sources…'
  try {
    let inspection = 'unknown'
    const turns = await api('GET', '/api/turns', undefined, {
      onResponse: (res) => {
        inspection = res.headers?.get('X-Dhakira-Capture-Inspection') ?? 'unknown'
      },
    })
    if (revision !== state.turnsRevision) return
    if (!Array.isArray(turns)) throw new Error('Invalid source list')
    state.turns = turns
    renderCaptureExclusions()
    if (state.searchQuery.length < 2) state.searchResults = null
    renderTurns()
    document.getElementById('conversations-count').textContent = `${turns.length} shown`
    const guide = document.getElementById('handoff-guide')
    // Only choose the initial disclosure state. Keep the instructions through refresh and review.
    if (guide.hidden) {
      guide.open = !turns.length && !state.searchQuery
      guide.hidden = false
    }
    notice.textContent =
      (turns.length ? 'Open a matching source to check its capture label. ' : 'No source turns shown. ') +
      (inspection === 'complete' ? '' : 'Partial or unconfirmed source inspection. Some files may be omitted; shown counts are not totals. ') +
      'Capture verification does not establish current truth, recall eligibility, indexing or delivery.'
  } catch {
    if (revision !== state.turnsRevision) return
    document.getElementById('conversations-count').textContent = ''
    notice.textContent = 'Source check failed. Any previous results may be out of date. Refresh sources to retry.'
  }
}

function updateSourceSearch(value) {
  state.searchQuery = value.trim()
  const label = state.searchQuery ? 'Clear search and refresh' : 'Refresh sources'
  document.getElementById('source-refresh').textContent = label
  document.getElementById('handoff-check').textContent = label
  scheduleSearch()
}

function refreshSources() {
  // Search results may lack capture evidence. Invalidate pending searches before inspecting all rows.
  if (state.searchQuery) {
    document.getElementById('search-input').value = ''
    updateSourceSearch('')
  }
  // Put retry and the next source in reach now, not when a later response arrives.
  const check = loadTurns()
  document.getElementById('source-refresh').focus()
  return check
}

function filteredTurns() {
  if (state.searchQuery.length >= 2 && state.searchResults !== null) return state.searchResults
  if (!state.searchQuery) return state.turns
  const q = state.searchQuery.toLowerCase()
  return state.turns.filter(
    (t) =>
      t.userContent.toLowerCase().includes(q) ||
      t.assistantContent.toLowerCase().includes(q) ||
      (t.tool || '').toLowerCase().includes(q),
  )
}

function renderTurns() {
  const list = document.getElementById('conversations-list')
  const turns = filteredTurns()

  // Update search result count
  const countEl = document.getElementById('search-count')
  if (state.searchQuery && countEl) {
    countEl.textContent = `${turns.length} result${turns.length === 1 ? '' : 's'}`
    countEl.classList.remove('hidden')
  } else if (countEl) {
    countEl.classList.add('hidden')
  }

  if (!turns.length) {
    list.innerHTML = state.searchQuery
      ? `<div class="empty-state">
          <div class="empty-state-icon">
            <svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
              <circle cx="11" cy="11" r="8"/>
              <path d="m21 21-4.35-4.35"/>
            </svg>
          </div>
          <div class="empty-state-title">No results</div>
          <div class="empty-state-body">No turns match <bdi>“${escapeHtml(state.searchQuery)}”</bdi>.</div>
        </div>`
      : ''
    return
  }

  const groups = groupTurnsByDate(turns)

  list.innerHTML = groups
    .map(
      (group, gi) => `
        <div class="turn-group" style="--delay: ${gi * 45}ms">
          <div class="turn-group-header">${escapeHtml(group.label)}</div>
          ${group.turns
            .map(
              (t, ti) => `
            <button type="button" class="turn-row" data-id="${escapeHtml(t.id)}" style="--delay: ${gi * 45 + ti * 18 + 20}ms">
              <span class="turn-row-badge">${toolBadge(t.tool)}</span>
              <span class="turn-row-text" dir="auto">${highlightText(truncate(t.userContent, 150), state.searchQuery)}</span>
              <span class="turn-row-time">${escapeHtml(captureLabel(t))}<br>${formatRelativeTime(t.timestamp)}</span>
            </button>
          `,
            )
            .join('')}
        </div>
      `,
    )
    .join('')

  list.querySelectorAll('.turn-row').forEach((row) => {
    row.addEventListener('click', () => openTurnModal(row.dataset.id))
  })
}

function scheduleSearch() {
  const revision = ++state.searchRevision
  const query = state.searchQuery
  if (state.searchTimer) clearTimeout(state.searchTimer)

  if (state.searchQuery.length < 2) {
    state.searchResults = null
    renderTurns()
    return
  }

  state.searchTimer = setTimeout(async () => {
    try {
      const resp = await api('GET', `/api/search?q=${encodeURIComponent(query)}&limit=20`)
      if (revision !== state.searchRevision) return
      state.searchResults = (resp.results ?? []).map((result) => result.turnPair)
      renderTurns()
    } catch {
      if (revision === state.searchRevision)
        showToast('Search failed. Your previous results are unchanged.', 'error')
    }
  }, 250)
}

function openTurnModal(id) {
  // Duplicate retained IDs cannot safely select a source or its capture label.
  if (filteredTurns().filter((t) => t.id === id).length > 1 || state.turns.filter((t) => t.id === id).length > 1) {
    showToast('Source identity is ambiguous. No source was selected.', 'error')
    return
  }
  const turn = filteredTurns().find((t) => t.id === id) ?? state.turns.find((t) => t.id === id)
  if (!turn) return
  state.modalReturnFocus = document.activeElement
  state.selectedTurn = turn
  state.lifecycleDetail = null
  state.lifecyclePreview = null
  document.getElementById('owner-controls').classList.add('hidden')
  document.getElementById('owner-form').classList.add('hidden')
  document.getElementById('owner-result').textContent = ''

  document.getElementById('modal-title').textContent = 'Source conversation'
  document.getElementById('modal-subtitle').textContent =
    `${turn.tool || 'unknown'} · ${formatDateTime(turn.timestamp)} · ${captureLabel(turn)}`

  document.getElementById('modal-body').innerHTML = `
    <div class="conv-block">
      <div class="conv-role user-role">You</div>
      <div class="conv-content" dir="auto">${escapeHtml(turn.userContent || '(empty)')}</div>
    </div>
    <div class="conv-block">
      <div class="conv-role">Assistant</div>
      <div class="conv-content" dir="auto">${escapeHtml(turn.assistantContent || '(empty)')}</div>
    </div>
    <p class="source-notice">${escapeHtml(captureLabel(turn))}. This describes retained capture evidence only, not current truth, recall eligibility, indexing or delivery. Historical dialogue is not automatically an accepted or current decision. An assistant suggestion is not owner confirmation.</p>
    <div class="modal-meta">
      <div class="modal-meta-item"><div class="field-label">Source project</div><div class="detail-value mono" dir="auto">${escapeHtml(turn.projectId || 'Unknown / legacy')}</div></div>
      <div class="modal-meta-item">
        <div class="field-label">Session</div>
        <div class="detail-value mono">${escapeHtml(turn.sourceSessionId || turn.sessionId)}</div>
      </div>
      <div class="modal-meta-item">
        <div class="field-label">Turn ID</div>
        <div class="detail-value mono">${escapeHtml(turn.id)}</div>
      </div>
    </div>
  `

  const dialog = document.getElementById('turn-modal')
  dialog.classList.remove('hidden')
  if (!dialog.open) dialog.showModal()
  loadOwnerDetail(turn.id)
}

function closeTurnModal() {
  const dialog = document.getElementById('turn-modal')
  if (dialog.open) dialog.close()
  dialog.classList.add('hidden')
  state.selectedTurn = null
  state.lifecycleDetail = null
  state.lifecyclePreview = null
  state.ownerRevision++
  if (state.modalReturnFocus?.isConnected) state.modalReturnFocus.focus()
  state.modalReturnFocus = null
}

// Consent observations never grant permission or replace the owner/privacy controller.
function sharingObservation(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'malformed'
  if (value.status === 'needs-review' && value.revision === null &&
    ['missing', 'invalid'].includes(value.reason)) return value.reason
  const policy = value.policy
  if (value.status === 'ready' && typeof value.revision === 'string' &&
    /^[a-f0-9]{64}$/.test(value.revision) && policy?.schemaVersion === 1 &&
    policy.mode === 'same-project' && policy.legacyGlobal === 'inspect-only' &&
    (policy.automaticLineage === undefined || policy.automaticLineage === 'registry-v1') &&
    typeof policy.initializedAt === 'string' && Number.isFinite(Date.parse(policy.initializedAt)))
    return 'ready'
  return 'malformed'
}
function renderSharingControls() {
  const missing = state.policyObservation === 'missing' && !state.policyBusy
  const ack = document.getElementById('policy-ack')
  ack.disabled = !missing
  document.getElementById('policy-enable').disabled = !missing || !ack.checked
}
function renderRecallReadiness() {
  const messages = {
    unchecked: 'Sharing policy has not been checked. Automatic recall is unconfirmed.',
    loading: 'Checking sharing consent. This does not enable automatic recall.',
    missing: 'Review sharing before automatic recall. Same-project sharing consent has not been granted.',
    invalid: 'Sharing policy is invalid. Automatic recall is blocked; enabling is unavailable. Inspect the policy before any repair.',
    malformed: 'Sharing policy response was malformed. Automatic recall is unconfirmed; enabling is unavailable.',
    unavailable: 'Sharing policy could not be checked. Automatic recall is unconfirmed; enabling is unavailable.',
    submitting: 'Submitting your explicit sharing acknowledgment. Outcome not yet confirmed.',
    busy: 'The wallet is busy. Sharing is unconfirmed. Choose Recheck sharing status before trying again. Nothing was retried automatically.',
    unconfirmed: 'Sharing change outcome is unconfirmed. Recheck sharing status before another explicit attempt; no automatic retry.',
    ready: 'Same-project sharing enabled; unscoped legacy content remains inspect-only. Capture, indexing and delivery are separate and are not verified by consent.',
  }
  const message = (messages[state.policyObservation] || messages.malformed) + ' Local inspection remains available.'
  document.getElementById('recall-readiness-status').textContent = message
  document.getElementById('policy-status').textContent = message
  // Only the existing privacy controller owns this observation. Never consume the
  // privacy field of a separately timed consent reply as a newer privacy state.
  const privacy = state.privacy
  document.getElementById('recall-readiness-privacy').textContent =
    state.statusRefreshFailed
      ? 'Owner/privacy availability is unconfirmed after a failed status check. Retained privacy is last observed, not current permission.' +
        (privacyUnresolved() || state.privacyBusy ? ' Privacy change is unconfirmed or in progress; inspect the same operation.' : '')
      : privacyUnresolved() || state.privacyBusy
        ? 'Privacy change is unconfirmed or in progress. Inspect the same operation; consent does not resume memory.'
        : !readablePrivacy(privacy)
          ? 'Owner/privacy availability is unconfirmed. Sharing consent alone cannot make recall available.'
          : privacy.paused
            ? 'Automatic memory is paused. Sharing consent does not resume it.'
            : privacy.effective.recall !== 'allowed'
              ? 'Pause is off, but the owner/privacy boundary still blocks recall.'
              : 'Pause is off; the owner/privacy boundary permits fresh work. This is not capture, indexing or delivery proof.'
  renderSharingControls()
}
async function loadPolicy() {
  if (state.policyBusy) return
  const epoch = ++state.policyEpoch
  state.policyObservation = 'loading'
  renderRecallReadiness()
  try {
    const value = await api('GET', '/api/policy')
    if (epoch !== state.policyEpoch) return
    const observation = sharingObservation(value)
    state.policy = ['ready', 'missing', 'invalid'].includes(observation) ? value : null
    state.policyObservation = observation
  } catch {
    if (epoch !== state.policyEpoch) return
    state.policy = null
    state.policyObservation = 'unavailable'
  }
  if (epoch === state.policyEpoch) renderRecallReadiness()
}
async function enablePolicy() {
  const ack = document.getElementById('policy-ack')
  if (!ack.checked || state.policyBusy || state.policyObservation !== 'missing' ||
    sharingObservation(state.policy) !== 'missing') return
  const epoch = ++state.policyEpoch
  state.policyBusy = true
  state.policyObservation = 'submitting'
  renderRecallReadiness()
  try {
    const value = await api('POST', '/api/policy', { mode: 'same-project', acknowledgeLegacyOmission: true })
    if (epoch !== state.policyEpoch) return
    if (sharingObservation(value) !== 'ready') throw new Error('unconfirmed sharing result')
    state.policy = value
    state.policyObservation = 'ready'
    ack.checked = false
    state.policyBusy = false
    renderRecallReadiness()
    await loadPolicy()
  } catch (error) {
    if (epoch !== state.policyEpoch) return
    state.policy = null
    state.policyObservation = error?.status === 503 && error?.code === 'writer_busy'
      ? 'busy' : 'unconfirmed'
    ack.checked = false
  } finally {
    if (epoch === state.policyEpoch) {
      state.policyBusy = false
      renderRecallReadiness()
    }
  }
}
// Owner controls use revision-bound engine previews; no UI-only mutation state.
async function loadOwnerDetail(id) {
  const policyEpoch = state.policyEpoch
  const canPublishPolicy = !state.policyBusy
  try {
    const [detail, policy] = await Promise.all([
      api('GET', '/api/lifecycle/records/turn/' + encodeURIComponent(id)),
      api('GET', '/api/policy'),
    ])
    if (state.selectedTurn?.id !== id) return
    state.lifecycleDetail = detail
    // Reads begun during grant cannot reconcile its later unknown outcome.
    // Source detail still renders; only a new post-settlement read may publish consent.
    if (canPublishPolicy && policyEpoch === state.policyEpoch && !state.policyBusy) {
      state.policyEpoch++
      state.policyObservation = sharingObservation(policy)
      state.policy = ['ready', 'missing', 'invalid'].includes(state.policyObservation) ? policy : null
      renderRecallReadiness()
    }
    const ready = sharingObservation(state.policy) === 'ready'
    const available =
      ready && detail.state === 'current' && detail.projectId !== 'global'
    document.getElementById('owner-controls').classList.remove('hidden')
    document.getElementById('owner-action-note').textContent =
      'Project: ' + detail.projectId + ' · State: ' +
      detail.lifecycle +
      ' · Authority: ' +
      detail.authority +
      (available
        ? '. Corrections retain the original dialogue as history.'
        : ready && detail.projectId !== 'global'
          ? '. This record is historical. Changing sharing will not make it current.'
          : '. Review policy in Connections & privacy. Historical or unscoped records cannot be silently reactivated.')
    document.getElementById('owner-context').disabled = !ready || detail.projectId === 'global'
    document.getElementById('owner-correct').disabled = !available
    document.getElementById('owner-retire').disabled = !available
    refreshOwnerDraftControls()
    if (ownerOperationUnresolved()) renderSubmittedOperation(state.ownerOperation)
  } catch {
    if (state.selectedTurn?.id !== id) return
    document.getElementById('owner-controls').classList.remove('hidden')
    document.getElementById('owner-action-note').textContent =
      'Current lifecycle state is unavailable. No correction or retirement can be confirmed.'
    document.getElementById('owner-context').disabled = true
    document.getElementById('owner-correct').disabled = true
    document.getElementById('owner-retire').disabled = true
  }
}
function beginOwnerAction(kind) {
  if (!state.lifecycleDetail || state.policy?.status !== 'ready' || ownerOperationUnresolved()) return
  state.lifecycleAction = kind
  document.getElementById('owner-preview').disabled = false
  document.getElementById('owner-check').classList.add('hidden')
  state.ownerRevision++
  state.lifecyclePreview = null
  document.getElementById('owner-form').classList.remove('hidden')
  document.getElementById('owner-commit').classList.add('hidden')
  document.getElementById('owner-preview-summary').textContent = ''
  document.getElementById('owner-result').textContent = ''
  const replacement = document.getElementById('owner-replacement')
  replacement.hidden = kind !== 'correct'
  document.querySelector('label[for="owner-replacement"]').hidden = kind !== 'correct'
  replacement.value = kind === 'correct' ? state.selectedTurn.userContent : ''
  document.getElementById('owner-effect').textContent =
    kind === 'correct'
      ? 'The new owner statement will replace this source in current recall. The entire original exchange will be historical-only; unrelated details in it may also stop being recalled.'
      : 'Retirement suppresses this exchange from automatic recall. It does not physically erase the source or remove copies already sent to assistants.'
  if (kind === 'correct') replacement.focus()
  else document.getElementById('owner-preview').focus()
}
async function previewOwnerAction() {
  const detail = state.lifecycleDetail
  const action = state.lifecycleAction
  if (!detail || !action || ownerOperationUnresolved()) return
  const revision = ++state.ownerRevision
  const button = document.getElementById('owner-preview')
  button.disabled = true
  state.lifecyclePreview = null
  document.getElementById('owner-commit').classList.add('hidden')
  const replacement = document.getElementById('owner-replacement').value.trim()
  try {
    const preview = await api('POST', '/api/lifecycle/preview', {
      kind: action,
      projectId: detail.projectId,
      target: detail.ref,
      ...(action === 'correct' ? { replacement } : {}),
    })
    if (state.lifecycleDetail !== detail || revision !== state.ownerRevision) return
    state.lifecyclePreview = preview
    document.getElementById('owner-preview-summary').textContent = [
      'Operation: ' + preview.operationId,
      'Action: ' + preview.kind,
      'Project: ' + preview.projectId,
      'Original source remains retained locally.',
      preview.replacement ? 'Replacement: ' + preview.replacement : '',
      ...(preview.warnings || []),
      'Preview expires: ' + formatDateTime(preview.expiresAt),
    ]
      .filter(Boolean)
      .join(' · ')
    document.getElementById('owner-commit').classList.remove('hidden')
    document.getElementById('owner-commit').textContent = 'Confirm this operation'
  } catch (error) {
    if (revision === state.ownerRevision && state.lifecycleDetail === detail)
      document.getElementById('owner-preview-summary').textContent = error.message
  } finally {
    if (revision === state.ownerRevision) button.disabled = ownerOperationUnresolved()
  }
}
function unusedPreviewRejection(error) {
  const codes = ['preview_expired', 'stale_preview', 'stale_policy', 'stale_source',
    'preview_mismatch', 'scope_mismatch', 'target_not_current', 'policy_needs_review',
    'owner_confirmation_required', 'invalid_confirmation', 'operation_pending',
    'lifecycle_capacity', 'operation_inventory_capacity', 'invalid_body', 'invalid_json']
  const status = error?.status
  return ((status >= 400 && status < 500) || status === 507) && codes.includes(error?.code)
    ? error.code : null
}
function ownerOperationTerminal(operation) {
  return operation && ['complete', 'unused-expired', 'unused-rejected'].includes(operation.status)
}
function ownerOperationUnresolved() {
  return Boolean(state.ownerOperation && !ownerOperationTerminal(state.ownerOperation))
}
function refreshOwnerDraftControls() {
  const blocked = ownerOperationUnresolved()
  const editable = state.policy?.status === 'ready' && state.lifecycleDetail?.state === 'current' &&
    state.lifecycleDetail.projectId !== 'global'
  for (const id of ['owner-correct', 'owner-retire']) document.getElementById(id).disabled = blocked || !editable
  document.getElementById('owner-preview').disabled = blocked
  document.getElementById('owner-replacement').disabled = blocked
}
function validOperationReceipt(receipt, preview) {
  return receipt?.operationId === preview.operationId &&
    ((receipt.state === 'complete' && receipt.durable === true) || (receipt.state === 'partial' && receipt.durable === false))
}
function renderSubmittedOperation(operation) {
  if (state.ownerOperation !== operation) return
  refreshOwnerDraftControls()
  const id = operation.preview.operationId
  const messages = {
    pending: 'Confirmation is pending. Keep this operation ID; draft edits are locked until its outcome is inspected.',
    partial: 'Partially applied; effects may already be active. Inspect or explicitly retry this same operation, not a new correction.',
    unknown: 'Outcome not confirmed. Your draft and operation ID are preserved. Inspect or explicitly retry this same operation.',
    complete: 'Change committed. Original evidence is retained; index refresh and assistant delivery are separate checks.',
    'unused-expired': 'The server rejected this expired unused preview. It is not committed; after inspection a fresh draft is allowed.',
    'unused-rejected': 'The server declined this unused preview. It is not committed; inspect current source and policy before a fresh draft.',
  }
  const replacement = operation.status === 'complete' && operation.preview.kind === 'correct' &&
    state.selectedTurn?.id === operation.sourceId && typeof operation.preview.replacement === 'string'
      ? 'Committed correction: ' + operation.preview.replacement + '\n' : ''
  document.getElementById('owner-result').textContent = replacement + 'Operation ' + id + ' for ' +
    (operation.preview.target?.id || operation.sourceId || 'the stored target') + ': ' + messages[operation.status]
  document.getElementById('owner-check').classList.remove('hidden')
  const button = document.getElementById('owner-commit')
  button.disabled = operation.status === 'pending'
  button.textContent = 'Retry operation ' + id
  button.classList.toggle('hidden', Boolean(ownerOperationTerminal(operation)))
}
async function commitOwnerAction() {
  const viewRevision = state.ownerRevision
  let operation = state.ownerOperation
  if (operation?.status === 'pending') return
  if (!operation || ownerOperationTerminal(operation)) {
    if (!state.lifecyclePreview) return
    operation = {
      preview: JSON.parse(JSON.stringify(state.lifecyclePreview)),
      sourceId: state.selectedTurn?.id,
      status: 'pending',
    }
    state.ownerOperation = operation
  }
  operation.status = 'pending'
  operation.unusedRejection = null
  renderSubmittedOperation(operation)
  try {
    const receipt = await api('POST', '/api/lifecycle/commit', {
      operationId: operation.preview.operationId,
      previewDigest: operation.preview.previewDigest,
      confirmation: 'apply',
    })
    if (state.ownerOperation !== operation || ownerOperationTerminal(operation)) return
    if (!validOperationReceipt(receipt, operation.preview)) throw new Error('Unconfirmed operation receipt')
    operation.status = receipt.state
    if (operation.status === 'complete') {
      state.lifecyclePreview = null
      if (viewRevision === state.ownerRevision && state.selectedTurn?.id === operation.sourceId &&
          document.getElementById('turn-modal').open &&
          (document.activeElement === document.body ||
           ['owner-replacement', 'owner-preview', 'owner-commit'].includes(document.activeElement?.id)))
        document.getElementById('owner-check').focus()
      document.getElementById('owner-form').classList.add('hidden')
      if (state.selectedTurn?.id === operation.sourceId) await loadOwnerDetail(operation.sourceId)
    }
  } catch (error) {
    if (state.ownerOperation !== operation || ownerOperationTerminal(operation)) return
    operation.status = 'unknown'
    operation.unusedRejection = unusedPreviewRejection(error)
  } finally {
    if (state.ownerOperation === operation) {
      if (!ownerOperationTerminal(operation) || viewRevision === state.ownerRevision) renderSubmittedOperation(operation)
      else refreshOwnerDraftControls()
    }
  }
}

// This previews prepared context only; receipts never imply assistant delivery.
function invalidateContextPreview() {
  state.contextController?.abort()
  state.contextController = null
  document.getElementById('context-preview-run').disabled = false
  state.contextRevision++
  document.getElementById('context-preview-text').textContent = ''
  document.getElementById('context-preview-receipt').textContent = ''
  document.getElementById('context-preview-status').textContent = 'Prompt or project changed. Prepare a new preview.'
}
function openContextPreview() {
  const project = state.lifecycleDetail?.projectId
  if (!project || project === 'global') return
  document.getElementById('context-project').value = project
  closeTurnModal()
  navigateTo('settings')
  invalidateContextPreview()
  document.getElementById('context-query').focus()
}
function contextOmissionReason(result) {
  const messages = {
    incognito: 'Capture and recall are paused. No context was prepared.',
    policy_needs_review: 'Review the sharing policy before preparing context.',
    scope_unknown: 'This project scope is unverified; no global fallback was used.',
    writer_busy: 'The wallet is busy. No context was prepared; try again after the active operation.',
    wallet_recovery_required: 'Wallet ownership needs explicit recovery before context can be verified.',
    state_unavailable: 'Canonical memory could not be verified. This is not a no-match result.',
    state_changed: 'Memory changed during preparation. Prepare a fresh preview.',
    invalid_query: 'Use a nonempty prompt no longer than 16,384 characters.',
    no_match: 'No verified context was prepared for this query.',
  }
  return messages[result.reason] || 'No verified context was prepared. This does not prove delivery or usefulness.'
}
function validPreparedReceipt(result, projectId) {
  const receipt = result.receipt
  const ids = (value, maximum) => Array.isArray(value) && value.length <= maximum &&
    value.every(id => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id))
  return result.policyStatus === 'ready' && result.projectId === projectId && receipt?.outcome === 'prepared' &&
    receipt.delivery === 'unverified' && /^[a-f0-9]{64}$/.test(receipt.outputHash || '') &&
    ids(receipt.includedTurnIds, 64) && ids(receipt.includedClaimIds, 128)
}
async function preparedTextHash(text) {
  if (!globalThis.crypto?.subtle) throw new Error('Hash verification unavailable')
  const bytes = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('')
}
async function prepareContextPreview() {
  const query = document.getElementById('context-query').value.trim()
  const projectId = document.getElementById('context-project').value.trim()
  state.contextController?.abort()
  const revision = ++state.contextRevision
  const status = document.getElementById('context-preview-status')
  const button = document.getElementById('context-preview-run')
  document.getElementById('context-preview-text').textContent = ''
  document.getElementById('context-preview-receipt').textContent = ''
  if (!query || query.length > 16384 || !projectId || projectId.length > 512) {
    status.textContent = 'Enter a project ID and a nonempty prompt (maximum 16,384 characters).'
    return
  }
  button.disabled = true
  const controller = new AbortController()
  state.contextController = controller
  const timeout = setTimeout(() => controller.abort(), 10_000)
  status.textContent = 'Preparing verified context locally…'
  try {
    const result = await api('POST', '/api/recall', { query, projectId }, { signal: controller.signal })
    if (revision !== state.contextRevision) return
    if (typeof result.text !== 'string' || !result.text.trim()) {
      status.textContent = contextOmissionReason(result)
      return
    }
    if (!validPreparedReceipt(result, projectId) || await preparedTextHash(result.text) !== result.receipt.outputHash)
      throw new Error('Context receipt could not be verified')
    if (revision !== state.contextRevision) return
    document.getElementById('context-preview-text').textContent = result.text
    document.getElementById('context-preview-receipt').textContent = JSON.stringify({
      projectId: result.projectId,
      historicalSourceIds: result.receipt.includedTurnIds,
      currentOwnerStatementIds: result.receipt.includedClaimIds,
      derived: result.receipt.derived,
      automaticLineage: result.receipt.automaticLineage,
      fallback: result.receipt.fallback,
      policyRevision: result.receipt.policyRevision,
      outputHash: result.receipt.outputHash,
      delivery: 'unverified',
    }, null, 2)
    status.textContent = 'Prepared locally; text hash matches the receipt. Not sent to an assistant. Sources and owner statements are listed separately, not added into a misleading memory total.'
  } catch {
    if (revision !== state.contextRevision) return
    status.textContent = 'Preview could not be verified. No context is shown; nothing was automatically retried.'
  } finally {
    clearTimeout(timeout)
    if (revision === state.contextRevision) {
      button.disabled = false
      state.contextController = null
    }
  }
}

// Recovery inspects a frozen operation and requires a second explicit confirmation.
function validRecoveryOperation(operation, id) {
  const preview = operation?.preview
  return operation && ['prepared', 'applying', 'complete'].includes(operation.status) &&
    preview?.operationId === id && /^op_[a-f0-9]{32}$/.test(id) &&
    /^[a-f0-9]{64}$/.test(preview?.previewDigest || '') && preview.target &&
    Number.isFinite(Date.parse(preview.expiresAt))
}
function operationSummary(operation) {
  const preview = operation.preview
  return [
    'Operation: ' + preview.operationId,
    'State: ' + operation.status,
    'Action: ' + preview.kind,
    'Project: ' + preview.projectId,
    'Target: ' + preview.target.kind + ' ' + preview.target.id,
    preview.replacement ? 'Replacement: ' + preview.replacement : '',
    ...(preview.warnings || []),
    'History remains retained. Already-delivered context cannot be retracted.',
  ].filter(Boolean).join(String.fromCharCode(10))
}
async function loadPendingOperations() {
  const container = document.getElementById('recovery-pending')
  const button = document.getElementById('recovery-refresh')
  button.disabled = true
  try {
    const result = await api('GET', '/api/lifecycle/operations')
    if (!Array.isArray(result.operationIds) || result.operationIds.some(id => !/^op_[a-f0-9]{32}$/.test(id)))
      throw new Error('Invalid inventory')
    container.textContent = result.operationIds.length
      ? 'Pending operation IDs: ' + result.operationIds.join(', ')
      : 'No applying operations were reported. You can still inspect a saved operation ID.'
  } catch {
    container.textContent = 'Pending operations could not be verified. Do not assume an earlier change was unapplied.'
  } finally {
    button.disabled = false
  }
}
function clearRecoveryView() {
  state.recoveryRevision++
  state.recoveryOperation = null
  document.getElementById('recovery-confirm').classList.add('hidden')
  document.getElementById('recovery-preview').textContent = ''
  document.getElementById('recovery-result').textContent = ''
}
async function inspectOwnerOperation(id = document.getElementById('recovery-id').value.trim()) {
  if (state.recoveryBusy) return
  clearRecoveryView()
  const revision = ++state.recoveryRevision
  state.recoveryOperation = null
  document.getElementById('recovery-confirm').classList.add('hidden')
  const panel = document.getElementById('recovery-preview')
  if (!/^op_[a-f0-9]{32}$/.test(id)) {
    panel.textContent = 'Enter a complete operation ID from the original preview or receipt.'
    return
  }
  document.getElementById('recovery-id').value = id
  try {
    const operation = await api('GET', '/api/lifecycle/operations/' + id)
    if (revision !== state.recoveryRevision) return
    if (!validRecoveryOperation(operation, id)) throw new Error('Invalid operation response')
    if (state.ownerOperation?.preview.operationId === id && state.ownerOperation.preview.previewDigest !== operation.preview.previewDigest)
      throw new Error('Stored operation digest changed')
    panel.textContent = operationSummary(operation)
    state.recoveryOperation = operation
    const releasedUnused = releaseInspectedUnusedPreview(operation)
    const expired = (releasedUnused && state.ownerOperation.status === 'unused-expired') ||
      (operation.status === 'prepared' && Date.parse(operation.preview.expiresAt) <= Date.now())
    if (operation.status === 'complete') {
      document.getElementById('recovery-result').textContent = 'Operation ' + id + ' is committed. No retry is needed; delivery to an assistant remains unverified.'
      markSubmittedOperationComplete(id)
    } else if (releasedUnused && state.ownerOperation.status === 'unused-rejected') {
      document.getElementById('recovery-result').textContent = 'The server declined this unused preview. Inspect current source and policy and create a fresh preview; it has not been reapplied.'
    } else if (expired) {
      const unresolved = ownerOperationUnresolved() && state.ownerOperation.preview.operationId === id
      document.getElementById('recovery-result').textContent = unresolved
        ? 'The preview appears expired, but its submitted outcome is unconfirmed. Explicitly retry the same operation for server validation, then inspect it; do not assume it was unused.'
        : 'The unused preview has expired. Inspect the source and create a fresh preview; it has not been reapplied.'
      if (unresolved) {
        document.getElementById('recovery-confirm').classList.remove('hidden')
        document.getElementById('recovery-confirm').textContent = 'Explicitly retry this stored operation'
      }
    } else {
      document.getElementById('recovery-result').textContent = 'Review the stored change above before explicitly confirming its resumption.'
      document.getElementById('recovery-confirm').classList.remove('hidden')
    }
  } catch {
    if (revision !== state.recoveryRevision) return
    panel.textContent = 'Operation ' + id + ' could not be inspected. Nothing was retried.'
    document.getElementById('recovery-result').textContent = 'Outcome unknown for ' + id + '. No completion is confirmed.'
  }
}
async function resumeOwnerOperation() {
  const operation = state.recoveryOperation
  if (!operation || state.recoveryBusy || operation.status === 'complete') return
  if (operation.status === 'prepared' && Date.parse(operation.preview.expiresAt) <= Date.now() &&
      !(ownerOperationUnresolved() && state.ownerOperation.preview.operationId === operation.preview.operationId)) return
  const button = document.getElementById('recovery-confirm')
  state.recoveryBusy = true
  document.getElementById('recovery-id').disabled = true
  document.getElementById('recovery-inspect').disabled = true
  button.disabled = true
  try {
    const receipt = await api('POST', '/api/lifecycle/commit', {
      operationId: operation.preview.operationId,
      previewDigest: operation.preview.previewDigest,
      confirmation: 'apply',
    })
    if (state.recoveryOperation !== operation) return
    if (!validOperationReceipt(receipt, operation.preview)) throw new Error('Unconfirmed operation receipt')
    document.getElementById('recovery-result').textContent = receipt.state === 'complete' && receipt.durable
      ? 'Same operation committed: ' + operation.preview.operationId + '. Index refresh is pending; original evidence is retained.'
      : 'Still partial. Inspect the same operation again; do not create a different correction to bypass it.'
    if (receipt.state === 'complete' && receipt.durable) {
      markSubmittedOperationComplete(operation.preview.operationId)
      state.recoveryOperation = null
      button.classList.add('hidden')
    }
  } catch (error) {
    if (state.recoveryOperation !== operation) return
    if (state.ownerOperation?.preview.operationId === operation.preview.operationId)
      state.ownerOperation.unusedRejection = unusedPreviewRejection(error)
    document.getElementById('recovery-result').textContent = 'Outcome is unconfirmed. The operation ID is preserved; inspect it again before retrying.'
    state.recoveryOperation = null
    button.classList.add('hidden')
  } finally {
    state.recoveryBusy = false
    document.getElementById('recovery-id').disabled = false
    document.getElementById('recovery-inspect').disabled = false
    button.disabled = false
  }
}
function releaseInspectedUnusedPreview(inspected) {
  const submitted = state.ownerOperation
  if (!submitted || submitted.status === 'pending' || !submitted.unusedRejection ||
      inspected.status !== 'prepared' || inspected.preview.operationId !== submitted.preview.operationId ||
      inspected.preview.previewDigest !== submitted.preview.previewDigest) return false
  // A client clock alone never authorizes release: require the matched server's
  // explicit finite non-application refusal AND matching unused-plan inspection.
  submitted.status = submitted.unusedRejection === 'preview_expired' ? 'unused-expired' : 'unused-rejected'
  if (state.lifecyclePreview?.operationId === inspected.preview.operationId) state.lifecyclePreview = null
  refreshOwnerDraftControls()
  return true
}
function markSubmittedOperationComplete(id) {
  if (state.ownerOperation?.preview.operationId !== id) return
  state.ownerOperation.status = 'complete'
  if (state.lifecyclePreview?.operationId === id) state.lifecyclePreview = null
  refreshOwnerDraftControls()
}
async function checkOwnerOperation() {
  const viewRevision = state.ownerRevision
  const submitted = state.ownerOperation
  const preview = submitted?.preview ?? state.lifecyclePreview
  if (!preview) return
  try {
    const operation = await api('GET', '/api/lifecycle/operations/' + preview.operationId)
    if (submitted && state.ownerOperation !== submitted) return
    if (!submitted && state.lifecyclePreview !== preview) return
    if (!validRecoveryOperation(operation, preview.operationId) || operation.preview.previewDigest !== preview.previewDigest)
      throw new Error('Invalid operation response')
    // Reconcile only A's frozen record. Never clear a draft B before the view guard.
    if (operation.status === 'complete') markSubmittedOperationComplete(preview.operationId)
    else releaseInspectedUnusedPreview(operation)
    if (viewRevision !== state.ownerRevision) return
    if (submitted && ownerOperationTerminal(submitted) && state.selectedTurn?.id === submitted.sourceId)
      await loadOwnerDetail(submitted.sourceId)
    if (submitted && state.ownerOperation !== submitted) return
    if (viewRevision !== state.ownerRevision) return
    if (submitted) renderSubmittedOperation(submitted)
    document.getElementById('owner-result').textContent = operationSummary(operation) +
      (submitted && ['unused-expired', 'unused-rejected'].includes(submitted.status) ? ' · Server-rejected unused preview; a fresh draft is allowed.' : '')
  } catch {
    if (submitted && state.ownerOperation !== submitted) return
    if (!submitted && state.lifecyclePreview !== preview) return
    if (viewRevision !== state.ownerRevision) return
    document.getElementById('owner-result').textContent = 'Could not inspect operation ' + preview.operationId + '. Nothing was retried; the submitted operation is retained.'
  }
}

// ─── Profile ──────────────────────────────────────────────────────────────────

async function loadProfile() {
  try {
    const [profileResp, statusResp] = await Promise.all([
      api('GET', '/api/profile'),
      api('GET', '/api/status'),
    ])
    const content = profileResp.content ?? ''
    state.profileContent = content

    const meta = []
    if (statusResp.lastExtractionAt) {
      meta.push(`Last processing run: ${formatRelative(statusResp.lastExtractionAt)}`)
    }
    meta.push('Source coverage and freshness must be verified before automatic use')
    document.getElementById('profile-meta').textContent = meta.join(' · ')

    const empty = document.getElementById('profile-empty-state')
    const text = document.getElementById('profile-content-text')
    if (content.trim().length === 0) {
      empty.classList.remove('hidden')
      text.textContent = ''
    } else {
      empty.classList.add('hidden')
      text.textContent = content
    }
  } catch {
    showToast('Something went wrong. Try again.', 'error')
  }
}

async function regenerateProfile() {
  const btn = document.getElementById('regenerate-profile')
  const statusEl = document.getElementById('regenerate-status')
  btn.disabled = true
  statusEl.textContent = 'Processing pending captures…'
  try {
    const resp = await api('POST', '/api/extract', {})
    if (resp.ok) {
      statusEl.textContent = `Stored ${resp.stats.memoriesCreated} new and ${resp.stats.memoriesUpdated} updated claims${resp.stats.derivedRefreshPending ? '; context/index refresh still pending' : ''}. This does not prove cross-tool delivery.`
      await loadProfile()
    } else {
      statusEl.textContent = `Failed: ${resp.error}`
    }
  } catch (e) {
    statusEl.textContent = `Failed: ${e.message}`
  } finally {
    btn.disabled = false
  }
}

const RECORD_SAVED_EVENT = 'dhakira:record-event'
function recordId(value) { return typeof value === 'string' && /^event_(?:[a-f0-9]{32}|[a-f0-9]{64})$/.test(value) }
function recordDigest(value) { return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value) }
function recordRevision(value) { return typeof value === 'string' && /^prv_[a-f0-9]{64}$/.test(value) }
function readablePrivacy(value) {
  return value && ['legacy', 'enrolled'].includes(value.status) && recordRevision(value.revision) &&
    typeof value.paused === 'boolean' && value.barrier === 'open' && validCaptureRules(value.captureExclusions) &&
    ['capture', 'recall', 'processing'].every(k => ['allowed', 'blocked'].includes(value.effective?.[k]))
}
function recordMessage(value) { document.getElementById('record-status').textContent = value }
function recordReady() {
  return readablePrivacy(state.privacy) && !state.privacyBusy && !privacyUnresolved() &&
    !state.recordBusy && !state.recordEvent && !state.recordStorageBlocked
}
function renderRecord() {
  const draft = state.recordDraft
  document.getElementById('record-submit').disabled = !recordReady()
  document.getElementById('record-confirm').disabled = !draft || !recordReady() ||
    (draft.privacy.paused && !document.getElementById('record-ack').checked)
  document.getElementById('record-ack').disabled = !draft || !draft.privacy.paused || !recordReady()
  document.getElementById('record-cancel').disabled = !draft || state.recordBusy || !!state.recordEvent
  document.getElementById('record-inspect').disabled = !state.recordEvent || state.recordBusy
  document.getElementById('record-new').disabled = !state.recordEvent || !state.recordInspected || state.recordBusy
  document.getElementById('record-event-id').textContent = state.recordEvent?.eventId || draft?.eventId || ''
}
function invalidateRecordDraft() {
  if (state.recordEvent) return // Submitted identity/ambiguity never follows editor edits.
  state.recordEpoch++
  state.recordDraft = null
  state.recordBusy = false
  document.getElementById('record-ack').checked = false
  document.getElementById('record-review').textContent = ''
  renderRecord()
}
function cancelRecordDraft() {
  if (state.recordEvent || state.recordBusy) return
  invalidateRecordDraft()
  recordMessage('Review cancelled. No record submitted.')
  document.getElementById('record-input').focus()
}
function validRecordBinding(value) {
  return value && Object.keys(value).length === 3 && recordId(value.eventId) &&
    recordDigest(value.normalizedContentDigest) &&
    (value.acknowledgedPrivacyRevision === null || recordRevision(value.acknowledgedPrivacyRevision))
}
function restoreRecordEvent() {
  try {
    const raw = localStorage.getItem(RECORD_SAVED_EVENT)
    if (!raw) return
    const value = JSON.parse(raw)
    if (!validRecordBinding(value)) throw new Error('invalid')
    state.recordEvent = value
    state.recordInspected = false
    state.recordDraft = null
    document.getElementById('record-ack').checked = false
    recordMessage('Saved event identity retained. Inspect this event; no content or consent was restored and nothing was retried.')
  } catch {
    state.recordStorageBlocked = true
    recordMessage('Saved record identity could not be read. New submissions are blocked; inspect your retained event using the owner CLI.')
  }
  renderRecord()
}
async function recordMemory() {
  if (!recordReady()) return
  const content = document.getElementById('record-input').value
  if (!content.trim() || content.length > 10000) return
  invalidateRecordDraft()
  const epoch = ++state.recordEpoch
  const revision = state.privacy.revision
  // A previously requested status response must not invalidate/reopen this review.
  state.privacyEpoch++
  state.recordBusy = true
  renderPrivacy(state.privacy)
  recordMessage('Reviewing this one local source; not yet saved.')
  try {
    const reply = await privacyWire('POST', '/api/record/preview', { content })
    if (epoch !== state.recordEpoch || state.recordEvent) return
    const value = reply.body
    if (reply.status !== 200 || value?.ok !== true || !recordId(value.eventId) ||
      !recordDigest(value.normalizedContentDigest) || !readablePrivacy(value.privacy) ||
      value.privacy.revision !== revision || state.privacy?.revision !== revision ||
      document.getElementById('record-input').value !== content) throw new Error('unconfirmed')
    state.recordDraft = { content, eventId: value.eventId,
      normalizedContentDigest: value.normalizedContentDigest, privacy: value.privacy }
    document.getElementById('record-review').textContent = content + '\n\nEvent: ' + value.eventId +
      '\nPrivacy revision: ' + value.privacy.revision + '\nPre-redaction content digest: ' + value.normalizedContentDigest
    document.getElementById('record-ack').checked = false
    recordMessage(value.privacy.paused ?
      'Save this one local source while automatic memory stays paused. Lexical registration only; no extraction, embeddings or new sharing consent. Known secrets are redacted before storage; indexing may remain pending.' :
      'Review this one local source. Lexical registration only; no extraction, embeddings or new sharing consent. Known secrets are redacted before storage; indexing may remain pending.')
  } catch {
    if (epoch === state.recordEpoch) recordMessage('Review unavailable or mismatched. No record submitted; review current privacy explicitly.')
  } finally {
    if (epoch === state.recordEpoch) {
      state.recordBusy = false
      renderRecord()
      if (state.recordDraft) document.getElementById(state.recordDraft.privacy.paused ? 'record-ack' : 'record-confirm').focus()
    }
  }
}
function matchingRecordedTurn(value, binding) {
  const turn = value?.turnPair, submitted = value?.submitted
  return value?.ok === true && validRecordBinding(submitted) &&
    submitted.eventId === binding.eventId && submitted.normalizedContentDigest === binding.normalizedContentDigest &&
    submitted.acknowledgedPrivacyRevision === binding.acknowledgedPrivacyRevision &&
    turn?.eventId === binding.eventId && turn.id === 'turn_' + binding.eventId.slice(6) &&
    turn.durable === true && turn.captureState === 'committed' && typeof turn.duplicate === 'boolean' &&
    typeof turn.indexed === 'boolean' && turn.followUp?.extraction === 'not-required' &&
    turn.followUp.index === (turn.indexed ? 'complete' : 'pending')
}
async function confirmRecordMemory() {
  const draft = state.recordDraft
  if (!draft || !recordReady() || draft.privacy.revision !== state.privacy?.revision ||
    document.getElementById('record-input').value !== draft.content ||
    (draft.privacy.paused && !document.getElementById('record-ack').checked)) return
  const binding = { eventId: draft.eventId, normalizedContentDigest: draft.normalizedContentDigest,
    acknowledgedPrivacyRevision: draft.privacy.paused ? draft.privacy.revision : null }
  try { localStorage.setItem(RECORD_SAVED_EVENT, JSON.stringify(binding)) } catch {
    recordMessage('Event metadata could not be saved. No record submitted. Enable local storage or use the owner CLI.')
    return
  }
  state.recordEvent = binding
  state.recordInspected = false
  state.recordDraft = null
  state.recordBusy = true
  const epoch = ++state.recordEpoch
  state.privacyEpoch++
  document.getElementById('record-ack').checked = false
  renderPrivacy(state.privacy)
  recordMessage('Submission outcome not yet confirmed. Event identity retained.')
  try {
    const reply = await privacyWire('POST', '/api/record', {
      content: draft.content, eventId: binding.eventId,
      ...(binding.acknowledgedPrivacyRevision ? { privacyAcknowledgment: {
        kind: 'record-while-paused', eventId: binding.eventId,
        privacyRevision: binding.acknowledgedPrivacyRevision, normalizedContentDigest: binding.normalizedContentDigest,
      } } : {}),
    })
    if (epoch !== state.recordEpoch) return
    if (reply.status !== 200 || !matchingRecordedTurn(reply.body, binding)) throw new Error('unconfirmed')
    recordMessage((reply.body.turnPair.indexed ? 'Saved locally; lexical registration complete.' :
      'Saved locally; lexical registration pending/not rechecked.') +
      ' Turn: ' + reply.body.turnPair.id + '; event: ' + binding.eventId +
      '; duplicate: ' + reply.body.turnPair.duplicate + '. This is local durability, not current policy permission. Automatic pause was not changed.')
    document.getElementById('record-input').value = ''
  } catch {
    if (epoch === state.recordEpoch) recordMessage('Record outcome unconfirmed. Keep event ' + binding.eventId + '; inspect it. No automatic retry or new event.')
  } finally {
    if (epoch === state.recordEpoch) {
      state.recordBusy = false
      renderRecord()
      document.getElementById('record-inspect').focus()
    }
  }
}
function matchingRecordInspection(value, binding) {
  if (value?.ok !== true || value.eventId !== binding.eventId || value.index !== 'not-checked' ||
    value.extraction !== 'not-required' || !['committed', 'pending', 'unknown'].includes(value.state) ||
    value.durable !== (value.state === 'committed')) return false
  if (value.state === 'unknown') return value.record === null
  const record = value.record
  return record?.turnId === 'turn_' + binding.eventId.slice(6) &&
    record.normalizedContentDigest === binding.normalizedContentDigest &&
    (record.privacyRevision === null || recordRevision(record.privacyRevision)) &&
    (binding.acknowledgedPrivacyRevision === null || record.privacyRevision === binding.acknowledgedPrivacyRevision) &&
    (value.state === 'committed' ? recordDigest(record.planHash) : record.planHash === null)
}
async function inspectRecordEvent() {
  const binding = state.recordEvent
  if (!binding || state.recordBusy) return
  state.recordBusy = true
  state.recordInspected = false
  const epoch = ++state.recordEpoch
  renderRecord()
  try {
    const reply = await privacyWire('GET', '/api/record/events/' + binding.eventId)
    if (epoch !== state.recordEpoch) return
    if (reply.status !== 200 || !matchingRecordInspection(reply.body, binding)) throw new Error('unconfirmed')
    state.recordInspected = reply.body.state === 'committed'
    recordMessage(state.recordInspected ? 'Historical local source durability verified; turn ' + reply.body.record.turnId +
      '; event ' + binding.eventId + '. Index not-checked; not current permission. Pause remains unchanged.' :
      'Event ' + binding.eventId + ': ' + reply.body.state + '. Outcome remains unresolved; absence is not proof no request ran. Identity retained; no replay.')
  } catch {
    if (epoch === state.recordEpoch) recordMessage('Inspection unconfirmed or mismatched. Keep event ' + binding.eventId + '. No retry was submitted.')
  } finally {
    if (epoch === state.recordEpoch) { state.recordBusy = false; renderRecord() }
  }
}
function startDifferentRecord() {
  if (!state.recordEvent || !state.recordInspected || state.recordBusy) return
  try { localStorage.removeItem(RECORD_SAVED_EVENT) } catch {
    recordMessage('Could not clear the inspected event binding. No new record started.'); return
  }
  state.recordEvent = null
  state.recordInspected = false
  invalidateRecordDraft()
  document.getElementById('record-input').value = ''
  recordMessage('Start a different record with a new explicit review. No previous content or acknowledgment is reused.')
  document.getElementById('record-input').focus()
}

// ─── Settings ─────────────────────────────────────────────────────────────────

async function loadSettings() {
  if (state.privacyBusy) return
  const epoch = ++state.privacyEpoch
  try {
    const status = await api('GET', '/api/status')
    if (epoch !== state.privacyEpoch) return
    state.status = status
    state.statusRefreshFailed = false
    renderStatus(status)
    renderPrivacy(status.privacy)
  } catch {
    if (epoch !== state.privacyEpoch) return
    // Keep the last snapshot and operation binding; only availability became unknown.
    state.statusRefreshFailed = true
    renderRecallReadiness()
    updateStatusDot(true)
    showToast('Owner availability could not be checked. Retained privacy is last observed.', 'error')
  }
}

function renderStatus(status) {
  const turns = status.turnCount ?? 0
  const sessions = status.sessionCount ?? 0
  const checked = status.captureInspection !== undefined
  const lastCapture =
    checked && status.lastCaptureAt
      ? `Last verified capture ${formatRelativeTime(status.lastCaptureAt)}`
      : 'No completed capture verified in this inspection'
  const turnsLine = checked
    ? `${turns} verified-complete source turn${turns === 1 ? '' : 's'} across ${sessions} session${sessions === 1 ? '' : 's'}`
    : 'Capture verification unavailable'
  const counts = status.captureCounts
  const evidenceLine = counts
    ? `${status.retainedTurnCount} retained source turns inspected · ${counts.pending} pending · ${counts.corrupt} corrupt · ${counts.legacy_unknown} legacy unknown · ${counts.unverified ?? 'unknown'} unverified`
    : 'Retained source states unavailable'
  const coverageLine = status.captureInspection?.complete
    ? 'Source-file inspection complete; not a whole-wallet inventory.'
    : 'Inspection incomplete; counts are lower bounds, not totals.'

  document.getElementById('status-content').innerHTML = `
    <div class="status-sentence">${escapeHtml(turnsLine)}</div>
    <div class="status-meta">${escapeHtml(lastCapture)}</div>
    <div class="status-meta">${escapeHtml(evidenceLine)}</div>
    <div class="status-meta">${escapeHtml(coverageLine)}</div>
    <div class="status-meta">Capture verification is not current truth, recall eligibility, indexing or delivery.</div>
    <div class="status-item" style="margin-top:6px">
      <div class="status-label">Wallet</div>
      <div class="status-value mono">${escapeHtml(status.walletDir)}</div>
    </div>
  `
}

function updateStatusDot(incognito) {
  const dot = document.getElementById('status-dot')
  const label = document.getElementById('status-dot-label')
  if (!dot || !label) return
  if (state.statusRefreshFailed) {
    dot.className = 'status-dot'
    label.textContent = 'Owner availability unconfirmed'
    return
  }
  if (incognito) {
    dot.className = 'status-dot'
    label.textContent = 'Automatic memory blocked or unconfirmed'
  } else {
    dot.className = 'status-dot active'
    label.textContent = 'Daemon reachable'
  }
}

// Prospective selectors come only from inspected provenance or explicit pure resolution.
function exactCaptureProject(value, selectable = true) {
  if (typeof value !== 'string' || !value || value !== value.trim() || value === 'global' ||
    /[\p{Cc}\p{Cf}*?[\]{}\\]/u.test(value) || (selectable && value.startsWith('fp:'))) return false
  let bytes = 0
  for (const c of value) {
    const n = c.codePointAt(0)
    if (n >= 0xd800 && n <= 0xdfff) return false
    bytes += n <= 0x7f ? 1 : n <= 0x7ff ? 2 : n <= 0xffff ? 3 : 4
  }
  return bytes <= 512
}
function nativeSelector(value, selectable = true) {
  return value && exactCaptureProject(value.projectId, selectable) &&
    typeof value.tool === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value.tool) &&
    typeof value.sessionId === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value.sessionId)
}
function captureTarget(value) {
  if (!value || !exactCaptureProject(value.projectId) ||
    !['committed', 'historical-project-only'].includes(value.evidence)) return null
  if (value.session !== null && (value.evidence !== 'committed' ||
    !nativeSelector({ projectId: value.projectId, ...value.session }))) return null
  return { projectId: value.projectId, session: value.session === null ? null :
    { tool: value.session.tool, sessionId: value.session.sessionId }, evidence: value.evidence }
}
function captureTargets() {
  const targets = new Map()
  for (const turn of state.turns) {
    const target = captureTarget(turn.captureTarget)
    if (!target) continue
    const key = JSON.stringify([target.projectId, target.session?.tool ?? null, target.session?.sessionId ?? null])
    if (!targets.has(key)) targets.set(key, target)
  }
  return [...targets.values()]
}
function captureTargetLabel(target) {
  return target.projectId + (target.session ? ' · ' + target.session.tool + ' · ' + target.session.sessionId : ' · project only; no native session')
}
function captureControlsReady() { return readablePrivacy(state.privacy) && !state.privacyBusy && !privacyUnresolved() }
function renderCaptureExclusions() {
  const ready = captureControlsReady()
  const select = document.getElementById('exclusion-target')
  const selected = select.value
  select.replaceChildren()
  const empty = document.createElement('option')
  empty.value = ''; empty.textContent = 'Choose an inspected exact capture target'
  select.appendChild(empty)
  const targets = captureTargets()
  for (const target of targets) {
    const option = document.createElement('option')
    option.value = JSON.stringify(target); option.textContent = captureTargetLabel(target)
    select.appendChild(option)
  }
  select.value = targets.some(t => JSON.stringify(t) === selected) ? selected : ''
  select.disabled = !ready
  document.getElementById('exclusion-input').disabled = !ready
  document.getElementById('exclusion-resolve').disabled = !ready
  const target = state.captureSelection
  document.getElementById('exclusion-scope').disabled = !ready || !target?.session
  if (!target?.session) document.getElementById('exclusion-scope').value = 'project'
  document.getElementById('exclusion-native-note').textContent = target?.session ?
    'Native session: ' + target.session.tool + ' · ' + target.session.sessionId :
    'Native identity absent. Only exact project exclusion is available; grouping IDs are not native sessions.'
  document.getElementById('exclusion-preview').disabled = !ready || !target
  const rules = document.getElementById('exclusion-rules')
  rules.replaceChildren()
  const values = state.privacy?.captureExclusions
  let ruleIndex = 0
  for (const selector of [...(values?.projects || []).map(projectId => ({ projectId })), ...(values?.sessions || [])]) {
    const row = document.createElement('li')
    const text = document.createElement('span')
    const label = selector.projectId + (selector.tool ? ' · ' + selector.tool + ' · ' + selector.sessionId : ' · all native sessions/tools')
    text.textContent = label
    row.appendChild(text)
    const remove = document.createElement('button')
    remove.type = 'button'; remove.className = 'btn btn-ghost'
    remove.id = 'exclusion-remove-' + ruleIndex++
    remove.textContent = 'Preview removal: ' + label
    remove.disabled = !ready
    remove.addEventListener('click', () => previewCaptureRemoval(selector, remove.id))
    row.appendChild(remove); rules.appendChild(row)
  }
}
function invalidateCaptureSelection() {
  if (privacyUnresolved()) return
  state.captureSelectionEpoch++
  state.privacyEpoch++
  state.privacyBusy = false
  state.privacyPreview = null
  state.captureSelection = null
  document.getElementById('exclusion-resolved').textContent = ''
  renderPrivacy(state.privacy)
}
function selectCaptureTarget() {
  const raw = document.getElementById('exclusion-target').value
  invalidateCaptureSelection()
  if (!captureControlsReady()) return
  try {
    const value = captureTarget(JSON.parse(raw))
    if (!value || !captureTargets().some(t => JSON.stringify(t) === JSON.stringify(value))) return
    state.captureSelection = value
    document.getElementById('exclusion-resolved').textContent = 'Inspected exact target: ' + captureTargetLabel(value)
  } catch { /* No selector from an unverified or forged option. */ }
  renderCaptureExclusions()
}
async function resolveCaptureProject() {
  if (!captureControlsReady()) return
  const input = document.getElementById('exclusion-input').value
  invalidateCaptureSelection()
  const epoch = state.captureSelectionEpoch
  try {
    const reply = await privacyWire('POST', '/api/policy/resolve-project', { input })
    if (epoch !== state.captureSelectionEpoch || !captureControlsReady()) return
    if (reply.status !== 200 || !exactCaptureProject(reply.body?.projectId)) throw new Error('invalid')
    state.captureSelection = { projectId: reply.body.projectId, session: null, evidence: 'resolved' }
    document.getElementById('exclusion-resolved').textContent = 'Explicitly resolved project: ' + reply.body.projectId +
      '. This is a tag/ID, not discovered git or folder identity.'
  } catch {
    if (epoch === state.captureSelectionEpoch) document.getElementById('exclusion-resolved').textContent = 'Project resolution unavailable. No exclusion preview or change submitted.'
  }
  if (epoch === state.captureSelectionEpoch) renderCaptureExclusions()
}
async function previewCaptureExclusion() {
  const target = state.captureSelection
  if (!target || !captureControlsReady()) return
  const session = document.getElementById('exclusion-scope').value === 'session'
  if (session && !target.session) return
  return producePrivacyPreview(session ? { kind: 'exclude-session', projectId: target.projectId, ...target.session } :
    { kind: 'exclude-project', projectId: target.projectId }, 'exclusion-preview')
}
async function previewCaptureRemoval(selector, button = 'exclusion-preview') {
  if (!captureControlsReady()) return
  if (selector?.tool !== undefined) {
    if (!nativeSelector(selector, false)) return
    return producePrivacyPreview({ kind: 'remove-session-exclusion', projectId: selector.projectId,
      tool: selector.tool, sessionId: selector.sessionId }, button)
  }
  if (!exactCaptureProject(selector?.projectId, false)) return
  return producePrivacyPreview({ kind: 'remove-project-exclusion', projectId: selector.projectId }, button)
}
function exactPrivacyChange(value) {
  if (!value || typeof value !== 'object') return null
  if (value.kind === 'set-paused' && typeof value.enabled === 'boolean' && Object.keys(value).length === 2)
    return { kind: value.kind, enabled: value.enabled }
  if (['exclude-project', 'remove-project-exclusion'].includes(value.kind) &&
    Object.keys(value).length === 2 && exactCaptureProject(value.projectId, value.kind === 'exclude-project'))
    return { kind: value.kind, projectId: value.projectId }
  if (['exclude-session', 'remove-session-exclusion'].includes(value.kind) && Object.keys(value).length === 4 &&
    nativeSelector(value, value.kind === 'exclude-session'))
    return { kind: value.kind, projectId: value.projectId, tool: value.tool, sessionId: value.sessionId }
  return null
}
function samePrivacyChange(a, b) { return JSON.stringify(exactPrivacyChange(a)) === JSON.stringify(exactPrivacyChange(b)) }
function validCaptureRules(rules) {
  if (!rules || !Array.isArray(rules.projects) || !Array.isArray(rules.sessions) ||
    rules.projects.length + rules.sessions.length > 128 ||
    !rules.projects.every(p => exactCaptureProject(p, false)) ||
    !rules.sessions.every(s => nativeSelector(s, false))) return false
  return new Set(rules.projects).size === rules.projects.length &&
    new Set(rules.sessions.map(s => JSON.stringify([s.projectId, s.tool, s.sessionId]))).size === rules.sessions.length
}
function privacyRuleKey(value) {
  if (typeof value?.paused !== 'boolean' || !validCaptureRules(value.captureExclusions)) return null
  return JSON.stringify([value.paused, [...value.captureExclusions.projects].sort(),
    value.captureExclusions.sessions.map(s => JSON.stringify([s.projectId, s.tool, s.sessionId])).sort()])
}
function privacyPreviewSnapshotKey(value) {
  if (!readablePrivacy(value) || value.coverage !== 'enrolled-core-effects-only') return null
  const boundary = value.paused ? 'blocked' : 'allowed'
  if (!['capture', 'recall', 'processing'].every(k => value.effective[k] === boundary) ||
    (value.status === 'legacy' && (value.captureExclusions.projects.length || value.captureExclusions.sessions.length))) return null
  return JSON.stringify([value.coverage, value.status, value.revision, value.barrier, privacyRuleKey(value),
    value.effective.capture, value.effective.recall, value.effective.processing])
}
function exactPrivacyTransition(preview, current, change) {
  const snapshot = privacyPreviewSnapshotKey(preview.before)
  if (!snapshot || snapshot !== privacyPreviewSnapshotKey(current)) return false
  const before = privacyRuleKey(preview.before)
  if (!before || before !== privacyRuleKey(current) || !privacyRuleKey(preview.after)) return false
  const after = { paused: current.paused, captureExclusions: {
    projects: [...current.captureExclusions.projects], sessions: [...current.captureExclusions.sessions] } }
  if (change.kind === 'set-paused') after.paused = change.enabled
  else if (change.tool === undefined) {
    after.captureExclusions.projects = after.captureExclusions.projects.filter(p => p !== change.projectId)
    if (change.kind === 'exclude-project') after.captureExclusions.projects.push(change.projectId)
  } else {
    after.captureExclusions.sessions = after.captureExclusions.sessions.filter(s =>
      s.projectId !== change.projectId || s.tool !== change.tool || s.sessionId !== change.sessionId)
    if (change.kind === 'exclude-session') after.captureExclusions.sessions.push({
      projectId: change.projectId, tool: change.tool, sessionId: change.sessionId })
  }
  return privacyRuleKey(preview.after) === privacyRuleKey(after) && preview.changed === (before !== privacyRuleKey(after))
}
function exclusionMembership(rules, change) {
  if (!rules || !Array.isArray(rules.projects) || !Array.isArray(rules.sessions)) return null
  return change.tool === undefined ? rules.projects.includes(change.projectId) :
    rules.sessions.some(s => s.projectId === change.projectId && s.tool === change.tool && s.sessionId === change.sessionId)
}

// Receipt identity survives ambiguity/reload; only explicit inspection reconciles it.
const PRIVACY_SAVED_ID = 'dhakira:privacy-operation'
function privacyId(id) {
  return typeof id === 'string' && /^pop_[a-f0-9]{32}$/.test(id)
}
function privacyUnresolved() {
  return state.privacyOperation && state.privacyOperation.state !== 'complete'
}
function renderPrivacy(value, inspected = false) {
  if (privacyUnresolved() && !inspected) value = state.privacy
  const oldRevision = state.privacy?.revision
  if (!state.recordEvent && (oldRevision !== value?.revision || !readablePrivacy(value))) invalidateRecordDraft()
  if (state.privacyPreview && state.privacyPreview.expectedRevision !== value?.revision) {
    state.privacyPreview = null
    state.privacyEpoch++
  }
  state.privacy = value || null
  renderRecallReadiness()
  const known =
    value && typeof value.paused === 'boolean' && /^prv_[a-f0-9]{64}$/.test(value.revision || '')
  const open =
    known &&
    !value.paused &&
    ['capture', 'recall', 'processing'].every((k) => value.effective?.[k] === 'allowed')
  const uncertain = privacyUnresolved() || state.privacyBusy
  const toggle = document.getElementById('incognito-toggle')
  toggle.checked = known ? value.paused : true
  toggle.disabled = !known || Boolean(uncertain)
  document.getElementById('incognito-label').textContent = uncertain
    ? 'Change unconfirmed — inspect the same operation'
    : !known
      ? 'Automatic memory unavailable'
      : value.paused
        ? 'Durable pause is on'
        : open
          ? 'Durable pause is off — privacy boundary allows new work'
          : 'Durable pause is off — automatic memory blocked or pending'
  renderRecord()
  renderCaptureExclusions()
  document
    .getElementById('incognito-indicator')
    .classList.toggle('hidden', Boolean(open && !uncertain))
  updateStatusDot(!open || Boolean(uncertain))
  document.getElementById('privacy-confirm').disabled = !state.privacyPreview || Boolean(uncertain)
  document.getElementById('privacy-cancel').disabled = !state.privacyPreview || Boolean(uncertain)
}
function privacyMessage(message) {
  document.getElementById('privacy-result').textContent = message
}
function restorePrivacyOperation() {
  let id
  try {
    id = localStorage.getItem(PRIVACY_SAVED_ID)
  } catch {
    /* manual inspection remains */
  }
  if (!privacyId(id)) return
  state.privacyOperation = { operationId: id, state: 'unconfirmed' }
  document.getElementById('privacy-operation-id').value = id
  privacyMessage('Saved operation: inspect this exact ID before a new change. No automatic retry.')
  renderPrivacy(state.privacy)
}
async function toggleIncognito(enabled) {
  return producePrivacyPreview({ kind: 'set-paused', enabled }, 'incognito-toggle')
}
async function producePrivacyPreview(value, returnFocus = 'incognito-toggle') {
  if (state.privacyBusy || privacyUnresolved()) return
  const change = exactPrivacyChange(value)
  if (!change) return
  const epoch = ++state.privacyEpoch
  state.privacyPreview = null
  state.privacyReturnFocus = returnFocus
  state.privacyBusy = true
  renderPrivacy(state.privacy)
  try {
    const policy = await api('GET', '/api/policy')
    if (epoch !== state.privacyEpoch) return
    if (!readablePrivacy(policy.privacy)) throw new Error('unavailable')
    const revision = policy.privacy.revision
    renderPrivacy(policy.privacy)
    const preview = await api('POST', '/api/policy/preview', { expectedRevision: revision, change })
    if (epoch !== state.privacyEpoch) return
    if (!privacyId(preview.operationId) || !recordDigest(preview.previewDigest) ||
      preview.expectedRevision !== revision || !samePrivacyChange(preview.change, change) ||
      !exactPrivacyTransition(preview, policy.privacy, change) ||
      preview.enrollment !== (policy.privacy.status === 'legacy' ? 'first-change-holds-old-work' : 'already-enrolled') ||
      !Array.isArray(preview.warnings) || preview.warnings.length !== 4 ||
      !['no-erasure', 'no-replay', 'already-delivered-not-retractable', 'core-effects-only']
        .every((warning, index) => preview.warnings[index] === warning) ||
      typeof preview.changed !== 'boolean' || typeof preview.expiresAt !== 'string' ||
      !Number.isFinite(Date.parse(preview.expiresAt)) ||
      Date.parse(preview.expiresAt) <= Date.now() || typeof preview.before?.paused !== 'boolean' ||
      typeof preview.after?.paused !== 'boolean' ||
      (change.kind === 'set-paused' ? preview.after.paused !== change.enabled :
        exclusionMembership(preview.after.captureExclusions, change) !== change.kind.startsWith('exclude-')))
      throw new Error('mismatched preview')
    state.privacyPreview = preview
    const target = change.kind === 'set-paused' ? (change.enabled ? 'Pause automatic memory' : 'Resume fresh automatic memory') :
      change.kind + ': ' + change.projectId + (change.tool ? ' · ' + change.tool + ' · ' + change.sessionId : '') +
      '; rule before: ' + exclusionMembership(preview.before.captureExclusions, change) +
      '; rule after: ' + exclusionMembership(preview.after.captureExclusions, change)
    privacyMessage(target + '; changed: ' + preview.changed + (preview.changed ? '.' : ' (no-op).') +
      (preview.enrollment === 'first-change-holds-old-work' ? ' First enrollment holds old pending work.' : '') +
      ' No erasure, no backlog replay, no retraction of already sent context. Confirm only this exact preview.')
  } catch {
    if (epoch === state.privacyEpoch) privacyMessage('Preview unavailable. No commit submitted. Inspect current policy before trying again.')
  } finally {
    if (epoch === state.privacyEpoch) {
      state.privacyBusy = false
      renderPrivacy(state.privacy)
      if (state.privacyPreview) document.getElementById('privacy-confirm').focus()
    }
  }
}
function cancelPrivacyPreview() {
  if (state.privacyBusy || privacyUnresolved()) return
  state.privacyEpoch++
  state.privacyPreview = null
  privacyMessage('Preview cancelled. No change submitted.')
  renderPrivacy(state.privacy)
  const target = state.privacyReturnFocus
  if (typeof target === 'string') document.getElementById(target).focus()
  else target?.focus()
}
async function privacyWire(method, path, body) {
  const response = await fetch(path, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Dhakira-Client': 'dashboard' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  return { status: response.status, body: await response.json() }
}
function matchingPrivacyReceipt(receipt, id, revision) {
  return (
    receipt?.operationId === id &&
    (!revision || receipt.fromRevision === revision) &&
    ['complete', 'pending', 'unconfirmed'].includes(receipt.state) &&
    typeof receipt.durable === 'boolean' &&
    (receipt.state === 'complete'
      ? receipt.durable && /^prv_[a-f0-9]{64}$/.test(receipt.toRevision || '')
      : !receipt.durable)
  )
}
async function confirmPrivacyPreview() {
  const preview = state.privacyPreview
  if (!preview || state.privacyBusy || privacyUnresolved()) return
  const operation = { operationId: preview.operationId, state: 'unconfirmed' }
  // Persist BEFORE sending. If storage fails, do not risk a nonrecoverable submit.
  try {
    localStorage.setItem(PRIVACY_SAVED_ID, operation.operationId)
  } catch {
    privacyMessage(
      'Operation ID could not be saved. No commit submitted. Use owner CLI or enable local storage.',
    )
    return
  }
  state.privacyOperation = operation
  state.privacyPreview = null
  state.privacyBusy = true
  const epoch = ++state.privacyEpoch
  document.getElementById('privacy-operation-id').value = operation.operationId
  renderPrivacy(state.privacy)
  try {
    const reply = await privacyWire('POST', '/api/policy/commit', {
      operationId: preview.operationId,
      previewDigest: preview.previewDigest,
      expectedRevision: preview.expectedRevision,
      confirmation: 'apply',
    })
    if (epoch !== state.privacyEpoch) return
    const receipt = reply.body
    if (
      !matchingPrivacyReceipt(receipt, operation.operationId, preview.expectedRevision) ||
      reply.status !== { complete: 200, pending: 202, unconfirmed: 503 }[receipt.state]
    )
      throw new Error('unconfirmed')
    // Even a complete receipt is not a current policy observation.
    privacyMessage(
      'Operation outcome: ' +
        receipt.state +
        '. Inspect this same operation for current policy. Old work is not replayed.',
    )
  } catch {
    if (epoch === state.privacyEpoch)
      privacyMessage(
        'Outcome unconfirmed. Keep this operation ID and inspect it; do not submit again.',
      )
  } finally {
    if (epoch === state.privacyEpoch) {
      state.privacyBusy = false
      renderPrivacy(state.privacy)
      document.getElementById('privacy-inspect').focus()
    }
  }
}
async function inspectPrivacyOperation() {
  if (state.privacyBusy) return
  const input = document.getElementById('privacy-operation-id')
  const id = privacyUnresolved() ? state.privacyOperation.operationId : input.value.trim()
  if (!privacyId(id)) {
    privacyMessage('Enter the full 36-character privacy operation ID.')
    return
  }
  input.value = id
  const epoch = ++state.privacyEpoch
  state.privacyBusy = true
  renderPrivacy(state.privacy)
  try {
    const reply = await privacyWire('GET', '/api/policy/operations/' + id)
    if (epoch !== state.privacyEpoch) return
    const value = reply.body
    if (
      reply.status !== 200 ||
      !matchingPrivacyReceipt(value.receipt, id) ||
      typeof value.historical !== 'boolean' ||
      !value.current ||
      !Object.hasOwn(value.current, 'revision') ||
      (value.receipt.state === 'complete' &&
        value.current.revision !== null &&
        value.historical !== (value.receipt.toRevision !== value.current.revision))
    )
      throw new Error('unconfirmed')
    state.privacyOperation = { operationId: id, state: value.receipt.state }
    // This accepted request still owns busy; rendering may retire the old preview's epoch.
    state.privacyBusy = false
    renderPrivacy(value.current, true)
    privacyMessage(
      'Operation: ' +
        value.receipt.state +
        (value.historical ? ' (historical receipt, not current permission)' : '') +
        '. Current privacy is shown separately. Local inspection remains available.',
    )
  } catch {
    if (epoch === state.privacyEpoch)
      privacyMessage('Operation remains unconfirmed or unknown. ID retained; no change retried.')
  } finally {
    if (epoch === state.privacyEpoch) {
      state.privacyBusy = false
      renderPrivacy(state.privacy)
    }
  }
}
// ─── Event Wiring ─────────────────────────────────────────────────────────────

function init() {
  // Navigation
  document.querySelectorAll('.nav-item').forEach((el) => {
    el.addEventListener('click', (e) => {
      e.preventDefault()
      navigateTo(el.dataset.page)
    })
  })

  // Search and read-only source inspection
  document.getElementById('search-input').addEventListener('input', (e) => updateSourceSearch(e.target.value))
  document.getElementById('handoff-check').addEventListener('click', refreshSources)
  document.getElementById('source-refresh').addEventListener('click', refreshSources)

  // / shortcut to focus search
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeTurnModal()
      return
    }
    if (
      e.key === '/' &&
      state.currentPage === 'conversations' &&
      document.activeElement?.tagName !== 'INPUT' &&
      document.activeElement?.tagName !== 'TEXTAREA'
    ) {
      e.preventDefault()
      document.getElementById('search-input').focus()
    }
  })

  // Turn modal
  document.getElementById('modal-close').addEventListener('click', closeTurnModal)
  document.getElementById('modal-cancel').addEventListener('click', closeTurnModal)
  document.getElementById('turn-modal').addEventListener('click', (e) => {
    if (e.target === e.currentTarget) closeTurnModal()
  })

  document.getElementById('turn-modal').addEventListener('cancel', (event) => {
    event.preventDefault()
    closeTurnModal()
  })

  // Profile
  document.getElementById('regenerate-profile').addEventListener('click', regenerateProfile)

  // Record memory
  document.getElementById('record-submit').addEventListener('click', recordMemory)

  document.getElementById('record-input').addEventListener('input', invalidateRecordDraft)
  document.getElementById('record-confirm').addEventListener('click', confirmRecordMemory)
  document.getElementById('record-cancel').addEventListener('click', cancelRecordDraft)
  document.getElementById('record-ack').addEventListener('change', renderRecord)
  document.getElementById('record-inspect').addEventListener('click', inspectRecordEvent)
  document.getElementById('record-new').addEventListener('click', startDifferentRecord)
  restoreRecordEvent()
  document.getElementById('exclusion-target').addEventListener('change', selectCaptureTarget)
  document.getElementById('exclusion-input').addEventListener('input', invalidateCaptureSelection)
  document.getElementById('exclusion-scope').addEventListener('change', () => {
    const target = state.captureSelection
    const scope = document.getElementById('exclusion-scope').value
    invalidateCaptureSelection()
    state.captureSelection = target
    document.getElementById('exclusion-scope').value = scope
    renderCaptureExclusions()
  })
  document.getElementById('exclusion-resolve').addEventListener('click', resolveCaptureProject)
  document.getElementById('exclusion-preview').addEventListener('click', previewCaptureExclusion)

  // Settings
  document.getElementById('incognito-toggle').addEventListener('change', (e) => {
    toggleIncognito(e.target.checked)
  })

  document.getElementById('privacy-confirm').addEventListener('click', confirmPrivacyPreview)
  document.getElementById('privacy-cancel').addEventListener('click', cancelPrivacyPreview)
  document.getElementById('privacy-inspect').addEventListener('click', inspectPrivacyOperation)
  document.getElementById('privacy-operation-id').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') { event.preventDefault(); inspectPrivacyOperation() }
  })
  document.getElementById('privacy-operation-id').addEventListener('input', () => {
    if (privacyUnresolved()) document.getElementById('privacy-operation-id').value = state.privacyOperation.operationId
  })
  restorePrivacyOperation()

  document.getElementById('recall-readiness-review').addEventListener('click', () => {
    navigateTo('settings')
    document.getElementById('policy-title').focus()
  })
  document.getElementById('policy-return').addEventListener('click', () => navigateTo('conversations'))
  document.getElementById('policy-refresh').addEventListener('click', loadPolicy)
  document.getElementById('policy-ack').addEventListener('change', renderSharingControls)
  document.getElementById('policy-enable').addEventListener('click', enablePolicy)
  document.getElementById('owner-context').addEventListener('click', openContextPreview)
  document.getElementById('context-preview-run').addEventListener('click', prepareContextPreview)
  for (const id of ['context-project', 'context-query']) {
    document.getElementById(id).addEventListener('input', invalidateContextPreview)
  }
  document
    .getElementById('owner-correct')
    .addEventListener('click', () => beginOwnerAction('correct'))
  document
    .getElementById('owner-retire')
    .addEventListener('click', () => beginOwnerAction('retire'))
  document.getElementById('owner-preview').addEventListener('click', previewOwnerAction)
  document.getElementById('owner-commit').addEventListener('click', commitOwnerAction)
  document.getElementById('owner-check').addEventListener('click', checkOwnerOperation)
  document.getElementById('recovery-refresh').addEventListener('click', loadPendingOperations)
  document.getElementById('recovery-inspect').addEventListener('click', () => inspectOwnerOperation())
  document.getElementById('recovery-confirm').addEventListener('click', resumeOwnerOperation)
  document.getElementById('recovery-id').addEventListener('input', () => {
    if (state.recoveryBusy) {
      document.getElementById('recovery-id').value = state.recoveryOperation?.preview.operationId || ''
      return
    }
    clearRecoveryView()
  })
  document.getElementById('owner-replacement').addEventListener('input', () => {
    if (ownerOperationUnresolved()) {
      document.getElementById('owner-replacement').value = state.ownerOperation.preview.replacement || ''
      return
    }
    state.ownerRevision++
    state.lifecyclePreview = null
    document.getElementById('owner-commit').classList.add('hidden')
  })

  // Boot: read-only consent observation; no automatic acknowledgment or writes.
  loadPolicy()
  loadTurns()
  const privacyBootEpoch = state.privacyEpoch
  api('GET', '/api/status')
    .then((s) => {
      if (privacyBootEpoch !== state.privacyEpoch) return
      state.status = s
      state.statusRefreshFailed = false
      renderPrivacy(s.privacy)
    })
    .catch(() => {
      if (privacyBootEpoch !== state.privacyEpoch) return
      state.statusRefreshFailed = true
      renderRecallReadiness()
      updateStatusDot(true)
    })
}

document.addEventListener('DOMContentLoaded', init)
