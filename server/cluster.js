const cluster = require('cluster');
const os = require('os');
const path = require('path');

const numWorkers = Math.max(1, parseInt(process.env.WORKERS, 10) || os.cpus().length);

if (cluster.isPrimary) {
  console.log(`Primary ${process.pid} starting ${numWorkers} worker processes...`);

  cluster.setupPrimary({
    exec: path.join(__dirname, 'index.js')
  });

  for (let i = 0; i < numWorkers; i++) {
    cluster.fork();
  }

  cluster.on('exit', (worker, code, signal) => {
    console.warn(`Worker ${worker.process.pid} exited (code=${code}, signal=${signal}). Respawning...`);
    setTimeout(() => cluster.fork(), 500);
  });
}
