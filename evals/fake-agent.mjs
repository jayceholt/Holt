#!/usr/bin/env node
let input = ''
for await (const chunk of process.stdin.setEncoding('utf8')) input += chunk
const { prompt } = JSON.parse(input), mode = process.env.FAKE_AGENT_MODE
const emit = event => console.log(JSON.stringify(event))
if (mode === 'hang') setInterval(() => {}, 1000)
else if (mode === 'corrupt') console.log('{"type":')
else if (mode === 'quota') emit({ type: 'error', code: 'QUOTA_EXCEEDED' })
else if (mode === 'deadline2') {
  for (let i = 0; i < 2; i++) emit({ type: 'error', code: 'DEADLINE_EXCEEDED' })
} else {
  emit({ type: 'tool_completed', id: '1' })
  if (mode === 'dup-tool') emit({ type: 'tool_completed', id: '1' })
  const text = mode === 'review-done' ? 'DONE' : mode === 'fail-off' && !prompt.includes('\n\n') ? 'FAIL' : 'PASS'
  emit({ type: 'message', text })
  if (mode !== 'missing-usage') emit({ type: 'usage', input: 10, output: 2 })
  emit({ type: 'done' })
}
