// Construct only protocol fields exercised by the pipeline. Never replay a saved
// session, a provider ID, a credential or a real response header in a test.
type Message = { role: 'user' | 'assistant'; content: string | object[] }
type Tool = { name: 'Read' | 'Write' | 'Bash'; input: Record<string, string> }
const user = (content: Message['content']): Message => ({ role: 'user', content })
const text = (value: string) => ({ type: 'text', text: value })
const reminder = '<system-reminder>Fixture context only.</system-reminder>\n'
const examples = [
  ['Which route should we keep?', 'Keep the river route because the bridge closes at dusk.'],
  ['Can we retry the export?', 'Only after we have checked the previous receipt.'],
  ['لماذا اخترنا القطار؟', 'لأن القطار يصل قبل موعد الاجتماع.'],
  [
    'Show the schedule as one line per stop.',
    `Stops in order:\n\`\`\`text\n${Array.from({ length: 12 }, (_, i) => `Stop ${i + 1}`).join('\n')}\n\`\`\``,
  ],
  ['Which test checks the menu title?', 'The navigation test checks the page title.'],
  ['Should we keep the empty state?', 'Keep it so that a new user can see where to start.'],
  ['Where does the list come from?', 'The list is rebuilt from the local timetable.'],
  ['Can a route have two names?', 'Yes. One is the local name and the other is a translation.'],
  ['Why sort by departure time?', 'That places the next service at the top.'],
  ['How do we handle midnight?', 'Show the local day beside each departure.'],
  ['Where should we show the fare?', 'Show it beside the route, before checkout.'],
  ['hi', 'Welcome to the timetable project.'],
] as const

function stream(answer: string, call?: Tool & { id: string }) {
  const events: object[] = [
    { type: 'content_block_start', index: 0, content_block: text('') },
    ...[answer.slice(0, 5), answer.slice(5)].map((chunk) => ({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text: chunk },
    })),
    { type: 'content_block_stop', index: 0 },
  ]
  if (call) {
    const input = JSON.stringify(call.input)
    events.push({
      type: 'content_block_start',
      index: 1,
      content_block: { type: 'tool_use', id: call.id, name: call.name, input: {} },
    })
    for (const part of [input.slice(0, 8), input.slice(8)])
      events.push({
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'input_json_delta', partial_json: part },
      })
    events.push({ type: 'content_block_stop', index: 1 })
  }
  return events
}

function exchange(
  id: string,
  messages: Message[],
  answer: string,
  events: object[] | null = null,
  title = false,
) {
  const body = events
    ? `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`
    : JSON.stringify({ role: 'assistant', content: [text(answer)] })
  return {
    id,
    method: 'POST',
    url: '/v1/messages',
    reqHeaders: {},
    reqBody: {
      model: title ? 'fixture-haiku' : 'fixture-chat',
      max_tokens: 256,
      system: title ? 'Generate a concise title.' : 'Use short, clear sentences.',
      messages,
      stream: events !== null,
    },
    respStatus: 200,
    respBodyRaw: body,
    respBodyText: body,
    respKind: events ? ('sse' as const) : ('json' as const),
    respSseEvents: events,
  }
}

function toolFlow(name: string, question: string, steps: Array<[string, Tool]>, answer: string) {
  const history = [user(reminder + question)]
  const records = []
  for (const [i, [narration, tool]] of steps.entries()) {
    const id = `${name}-call-${i}`
    records.push(exchange(id, [...history], narration, stream(narration, { id, ...tool })))
    history.push(
      { role: 'assistant', content: [text(narration), { type: 'tool_use', id, ...tool }] },
      user([{ type: 'tool_result', tool_use_id: id, content: 'fixture result' }]),
    )
  }
  records.push(exchange(`${name}-final`, history, answer, stream(answer)))
  return records
}

export function syntheticReplay(version: 1 | 2) {
  const modern = version === 2
  const preflight = Array.from({ length: modern ? 14 : 20 }, (_, i) => ({
    ...exchange(`probe-${i}`, [], ''),
    method: 'GET',
    url: i % 2 ? '/health' : '/v1/models',
    reqBody: null,
    respBodyRaw: '',
    respBodyText: '',
    respStatus: i % 2 ? 200 : 404,
  }))
  const titles = examples
    .slice(0, modern ? 7 : 8)
    .map(([question], i) =>
      exchange(`title-${i}`, [user(question)], JSON.stringify({ title: `Route ${i}` }), null, true),
    )
  const dialogue = examples
    .slice(0, modern ? 4 : 12)
    .map(([question, answer], i) =>
      exchange(
        `dialogue-${i}`,
        [user((i < 3 ? reminder : '') + question)],
        answer,
        i % 2 ? stream(answer) : null,
      ),
    )
  const tools = modern
    ? [
        ...toolFlow(
          'read',
          'What does the example print?',
          [
            [
              'Reading `sample.js` now.',
              { name: 'Read', input: { file_path: '/fixture/sample.js' } },
            ],
          ],
          'The example prints hello world.',
        ),
        ...toolFlow(
          'write',
          'Create and verify a timetable.',
          [
            [
              'Writing the fixture.',
              { name: 'Write', input: { file_path: '/fixture/stops.txt', content: 'Bridge' } },
            ],
            ['Checking the first stop.', { name: 'Bash', input: { command: 'head -1 stops.txt' } }],
          ],
          'The first stop is Bridge.',
        ),
        ...toolFlow(
          'count',
          'How many stops are listed?',
          [['Counting the stops.', { name: 'Bash', input: { command: 'wc -l stops.txt' } }]],
          'The route has twelve stops.',
        ),
      ]
    : []
  return [...preflight, ...titles, ...dialogue, ...tools].map((record, i) => ({
    ...record,
    startedAt: new Date(Date.UTC(2025, 0, 1, 12, i)).toISOString(),
  }))
}
