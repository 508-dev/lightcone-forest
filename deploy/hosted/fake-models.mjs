// Standalone fake model server for the staging override (OpenAI-compatible /models,
// /chat/completions and /embeddings). Node standard library only; returns synthetic answers and
// deterministic vectors. Adapted from the test suite's fake model server.
import { createServer } from 'node:http';

const port = Number(process.env.FAKE_MODELS_PORT || process.env.PORT || 8080);
const DIMENSIONS = 16;

function vectorFor(text) {
  let hash = 2166136261;
  for (const char of String(text)) {
    hash ^= char.codePointAt(0);
    hash = Math.imul(hash, 16777619);
  }
  const vector = new Array(DIMENSIONS).fill(0);
  vector[Math.abs(hash) % DIMENSIONS] = 1;
  return vector;
}

const sampleAnswer = {
  summary: 'A synthetic staging summary.',
  key_points: ['A synthetic key point.'],
  one_line: 'A synthetic staging story.',
  narrative: 'A synthetic staging discussion.',
  themes: ['Synthetic staging theme'],
  pushback: '',
  corrections: '',
  quotes: [],
  answer: 'yes',
  title: 'Synthetic staging topic',
  gist: 'A synthetic staging gist.',
  stance: 'neutral',
  summary_sentence: 'A synthetic staging sentence.',
};

const server = createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  res.setHeader('content-type', 'application/json');
  const url = req.url || '';
  if (url.endsWith('/models')) {
    return res.end(JSON.stringify({ data: [{ id: 'fake-chat' }, { id: 'fake-embedding' }] }));
  }
  let body = {};
  try { body = raw ? JSON.parse(raw) : {}; } catch { /* empty body */ }
  if (url.endsWith('/embeddings')) {
    const input = body.input === undefined ? [''] : body.input;
    const list = Array.isArray(input) ? input : [input];
    return res.end(JSON.stringify({
      data: list.map((text, index) => ({ index, embedding: vectorFor(text) })),
      usage: { prompt_tokens: list.join(' ').length },
    }));
  }
  if (url.endsWith('/chat/completions')) {
    const content = JSON.stringify(sampleAnswer);
    return res.end(JSON.stringify({
      choices: [{ message: { content } }],
      usage: { prompt_tokens: 10, completion_tokens: 10 },
    }));
  }
  res.statusCode = 404;
  res.end(JSON.stringify({ error: 'not found' }));
});

server.listen(port, '0.0.0.0', () => {
  console.log(`fake models listening on ${port}`);
});

function stop() {
  server.closeAllConnections?.();
  server.close(() => process.exit(0));
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
