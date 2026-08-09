await import('../../db.js');

if (process.send) {
  process.send({ ready: true }, () => process.exit(0));
} else {
  process.exit(0);
}
