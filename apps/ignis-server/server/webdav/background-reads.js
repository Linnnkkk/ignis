// Keep speculative reads out of the DAV agent's remaining two connection slots.
// Scope by backend instance: credentials and different vaults never share tasks.
const queues = new WeakMap();
const CONCURRENCY = 4;
const MAX_QUEUED = 1024;

function runBackgroundRead(backend, read) {
  let state = queues.get(backend);
  if (!state) {
    state = { active: 0, waiting: [] };
    queues.set(backend, state);
  }
  if (state.waiting.length >= MAX_QUEUED) {
    return Promise.reject(new Error('Background read queue full'));
  }
  return new Promise((resolve, reject) => {
    state.waiting.push({ read, resolve, reject });
    drain(state);
  });
}

function drain(state) {
  while (state.active < CONCURRENCY && state.waiting.length) {
    const task = state.waiting.shift();
    state.active++;
    Promise.resolve().then(task.read).then(task.resolve, task.reject).finally(() => {
      state.active--;
      drain(state);
    });
  }
}

module.exports = { runBackgroundRead };
