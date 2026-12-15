// Stand-in "assistant" for testing the plumbing: reads the prompt on stdin, answers with a canned reply.
let t = ''; for await (const c of process.stdin) t += c;
const msg = t.split('Their new message:\n')[1]?.trim() || '';
console.log(`(test assistant) You said: ${msg}`);
