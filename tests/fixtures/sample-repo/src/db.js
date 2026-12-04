// Minimal database access; the connection string comes from the environment.
const connectionString = process.env.DATABASE_URL;

async function query(sql) {
  if (!connectionString) throw new Error('DATABASE_URL is not set');
  // A real app would use a postgres client here.
  return { sql, connectionString: '[configured]' };
}

module.exports = { query };
