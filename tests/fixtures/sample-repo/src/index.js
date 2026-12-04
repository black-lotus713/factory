const http = require('node:http');
const { query } = require('./db');
const { charge } = require('./payments');

function add(a, b) {
  return a + b;
}

function createServer() {
  return http.createServer(async (req, res) => {
    if (req.url === '/health') {
      res.end('ok');
      return;
    }
    if (req.url === '/count') {
      const rows = await query('select count(*) from items');
      res.end(JSON.stringify(rows));
      return;
    }
    if (req.url === '/charge' && req.method === 'POST') {
      const result = await charge(100, 'eur');
      res.end(JSON.stringify(result));
      return;
    }
    res.statusCode = 404;
    res.end();
  });
}

if (require.main === module) {
  createServer().listen(process.env.PORT || 3000);
}

module.exports = { add, createServer };
