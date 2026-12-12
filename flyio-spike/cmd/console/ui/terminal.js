const status = document.querySelector('#status');
const output = document.querySelector('#output');
const form = document.querySelector('form');
const line = document.querySelector('#line');
const run = document.querySelector('#run');
const interrupt = document.querySelector('#interrupt');
const reconnect = document.querySelector('#reconnect');
let terminal;

function connect() {
  const decoder = new TextDecoder();
  status.textContent = 'Connecting';
  reconnect.disabled = true;
  const url = new URL('/terminal', location.href);
  url.protocol = 'ws:';
  terminal = new WebSocket(url);
  terminal.binaryType = 'arraybuffer';
  terminal.addEventListener('open', () => {
    status.textContent = 'Connected';
    line.disabled = run.disabled = interrupt.disabled = false;
  });
  terminal.addEventListener('message', ({ data }) => {
    const text = typeof data === 'string' ? data : decoder.decode(data, { stream: true });
    output.textContent = (output.textContent + text).slice(-65536);
    output.scrollTop = output.scrollHeight;
  });
  terminal.addEventListener('close', () => {
    status.textContent = 'Disconnected';
    line.disabled = run.disabled = interrupt.disabled = true;
    reconnect.disabled = false;
  });
}

form.addEventListener('submit', (event) => {
  event.preventDefault();
  if (terminal.readyState !== WebSocket.OPEN) return;
  terminal.send(line.value + '\r');
  line.value = '';
});
interrupt.addEventListener('click', () => {
  if (terminal.readyState === WebSocket.OPEN) terminal.send('\u0003');
});
reconnect.addEventListener('click', connect);
connect();
