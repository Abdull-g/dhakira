// Controller-only label assertions; these are not real-browser proofs.
import { readFileSync } from 'node:fs'
import { Script } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'

const source = readFileSync(new URL('../../src/dashboard/public/app.js', import.meta.url), 'utf8')
const html = readFileSync(new URL('../../src/dashboard/public/index.html', import.meta.url), 'utf8')
function element() {
  return {
    textContent: '',
    innerHTML: '',
    value: '',
    open: false,
    hidden: true,
    replaceChildren() {},
    appendChild() {},
    classList: { add() {}, remove() {}, toggle() {} },
    querySelectorAll: () => [],
    addEventListener() {},
    showModal() {
      this.open = true
    },
  }
}
function harness(inspection = 'complete', rows: unknown[] = []) {
  const elements = new Map<string, ReturnType<typeof element>>()
  const get = (id: string) => {
    if (!elements.has(id)) elements.set(id, element())
    return elements.get(id)!
  }
  const ui = new Script(
    source + '\n;({state,loadTurns,renderTurns,renderStatus,openTurnModal,captureLabel})',
  ).runInNewContext({
    document: {
      addEventListener() {},
      getElementById: get,
      createElement: element,
      querySelectorAll: () => [],
      activeElement: null,
    },
    fetch: vi.fn(async (path: string) => ({
      ok: true,
      status: 200,
      headers: { get: () => inspection },
      json: async () => (path === '/api/turns' ? rows : { state: 'unavailable' }),
    })),
    setTimeout: vi.fn(),
    clearTimeout: vi.fn(),
    console,
  })
  return { ui, get }
}
const pair = {
  id: 'turn_label',
  userContent: 'Synthetic source',
  assistantContent: 'Evidence only',
  timestamp: '2026-10-07T00:00:00.000Z',
  tool: 'codex',
  sessionId: 'native',
}
describe('capture readback labels', () => {
  it.each([
    ['verified_complete', 'Capture verified'],
    ['pending', 'Capture pending'],
    ['corrupt', 'Capture evidence corrupt'],
    ['legacy_unknown', 'Legacy capture unknown'],
    ['unverified', 'Capture unverified'],
  ])('labels %s independently in list and source inspection', (state, label) => {
    const h = harness()
    h.ui.state.turns = [{ ...pair, capture: { state } }]
    h.ui.renderTurns()
    expect(h.get('conversations-list').innerHTML).toContain(label)
    h.ui.openTurnModal(pair.id)
    expect(h.get('modal-subtitle').textContent).toContain(label)
    expect(h.get('modal-body').innerHTML).toContain(
      'not current truth, recall eligibility, indexing or delivery',
    )
  })
  it('refuses ambiguous source selection instead of showing another row’s capture label', () => {
    const h = harness()
    h.ui.state.turns = [
      { ...pair, capture: { state: 'verified_complete' } },
      { ...pair, capture: { state: 'corrupt' } },
    ]
    h.ui.openTurnModal(pair.id)
    expect(h.ui.state.selectedTurn).toBeNull()
    expect(h.get('turn-modal').open).toBe(false)
    expect(h.get('toast').textContent).toContain('Source identity is ambiguous')
  })

  it('does not invent capture verification for search or older API rows without the DTO', () => {
    const h = harness()
    expect(h.ui.captureLabel(pair)).toBe('Capture unverified')
    h.ui.renderStatus({ turnCount: 55, sessionCount: 5 })
    expect(h.get('status-content').innerHTML).toContain('Capture verification unavailable')
    expect(h.get('status-content').innerHTML).not.toContain('55 verified')
  })
  it('offers a handoff on an empty inspection without claiming there are no captures', async () => {
    const h = harness('partial')
    await h.ui.loadTurns()
    expect(h.get('handoff-guide')).toMatchObject({ hidden: false, open: true })
    expect(h.get('capture-inspection-notice').textContent).toContain('No source turns shown')
    expect(h.get('capture-inspection-notice').textContent).toContain('shown counts are not totals')
    expect(h.get('conversations-list').innerHTML).not.toMatch(/dhakira start|Start the daemon/i)
  })
  it('distinguishes shown rows from total/completed capture counts and exposes partial scan coverage', async () => {
    const h = harness('partial', [{ ...pair, capture: { state: 'pending' } }])
    await h.ui.loadTurns()
    expect(h.get('handoff-guide')).toMatchObject({ hidden: false, open: false })
    expect(h.get('conversations-count').textContent).toBe('1 shown')
    expect(h.get('capture-inspection-notice').textContent).toContain('shown counts are not totals')
    expect(h.get('conversations-list').innerHTML).toContain('Capture pending')
    expect(html).toContain('id="capture-inspection-notice"')
  })
  it('labels verified counts, legacy evidence and lower-bound inspection distinctly', () => {
    const h = harness()
    h.ui.renderStatus({
      turnCount: 1,
      sessionCount: 1,
      lastCaptureAt: pair.timestamp,
      retainedTurnCount: 7,
      captureCounts: { verified_complete: 1, pending: 2, corrupt: 1, legacy_unknown: 3 },
      captureInspection: { complete: false },
    })
    const status = h.get('status-content').innerHTML
    expect(status).toContain('1 verified-complete source turn across 1 session')
    expect(status).toContain(
      '7 retained source turns inspected · 2 pending · 1 corrupt · 3 legacy unknown',
    )
    expect(status).toContain('lower bounds, not totals')
    expect(status).toContain(
      'Capture verification is not current truth, recall eligibility, indexing or delivery',
    )
    expect(status).not.toContain('Never captured')
  })
  it('does not equate zero verified-complete count with never having captured legacy history', () => {
    const h = harness()
    h.ui.renderStatus({
      turnCount: 0,
      sessionCount: 0,
      lastCaptureAt: null,
      retainedTurnCount: 2,
      captureCounts: { verified_complete: 0, pending: 0, corrupt: 0, legacy_unknown: 2 },
      captureInspection: { complete: true },
    })
    expect(h.get('status-content').innerHTML).toContain(
      'No completed capture verified in this inspection',
    )
    expect(h.get('status-content').innerHTML).toContain('2 legacy unknown')
    expect(h.get('status-content').innerHTML).not.toContain('Never captured')
  })
})
