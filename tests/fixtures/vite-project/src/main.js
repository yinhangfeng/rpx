document.getElementById('app').innerHTML = '<h1 id="title">Vite E2E OK</h1><p id="count">0</p>';
let n = 0; setInterval(() => { n++; document.getElementById('count').textContent = String(n); }, 1000);
console.log('vite-e2e-main');
