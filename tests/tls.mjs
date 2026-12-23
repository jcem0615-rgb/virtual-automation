// How this process decides to talk to its database, and what it says when
// that goes wrong.
//
// These are pure functions, so they are cheap to test — and they are worth
// testing because the two URLs an operator naturally pastes both fail, and
// both fail in a way that reads on screen as a bad password rather than a
// broken deployment. Getting the explanation right is the difference between
// a five-minute fix and an afternoon.
import { check, section, done } from './lib.mjs';

const REPO = process.env.REPO
  ?? new URL('../', import.meta.url).pathname.replace(/\/$/, '');

// Each case needs a fresh import, because the connection is decided once at
// module load from the environment.
let n = 0;
// `describeSsl()` re-reads DATABASE_URL when it is called, not only at
// import, so anything asserting on it has to run while the environment is
// still applied — hence the optional callback.
const withEnv = async (env, fn) => {
  const saved = {};
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  try {
    const mod = await import(`${REPO}/backend/db.js?case=${n += 1}`);
    return fn ? await fn(mod) : mod;
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
};

section('DATABASE_SSL decides, and an sslmode already in the URL wins');
{
  const off = await withEnv({ DATABASE_URL: 'postgres://u:p@db.example.com/x',
    DATABASE_SSL: 'off' });
  check('off means in the clear', /off/.test(off.describeSsl()), off.describeSsl());

  const noVerify = await withEnv({ DATABASE_URL: 'postgres://u:p@db.example.com/x',
    DATABASE_SSL: 'no-verify' });
  check('no-verify means on but unchecked',
    /NOT verified/.test(noVerify.describeSsl()), noVerify.describeSsl());

  const verify = await withEnv({ DATABASE_URL: 'postgres://u:p@db.example.com/x',
    DATABASE_SSL: 'verify' });
  check('verify means on and checked',
    /verified/.test(verify.describeSsl()) && !/NOT/.test(verify.describeSsl()),
    verify.describeSsl());

  await withEnv({
    DATABASE_URL: 'postgres://u:p@db.example.com/x?sslmode=require',
    DATABASE_SSL: 'off' },
    (m) => check('an sslmode in the URL wins over the variable',
      /taken from DATABASE_URL/.test(m.describeSsl()), m.describeSsl()));
}

section('A database on this machine is in the clear; one over a network is not');
{
  const local = await withEnv({ DATABASE_URL: 'postgres://u:p@localhost:5432/x',
    DATABASE_SSL: undefined });
  check('localhost defaults to off', /off/.test(local.describeSsl()),
    local.describeSsl());

  const remote = await withEnv({ DATABASE_URL: 'postgres://u:p@db.example.com/x',
    DATABASE_SSL: undefined });
  check('a remote host defaults to verify', /verified/.test(remote.describeSsl()),
    remote.describeSsl());
}

section('The errors an operator actually hits are explained, not echoed');
{
  const { explainConnectionError } = await withEnv({});
  const cases = [
    ['a self-signed certificate', { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' },
      /DATABASE_CA_CERT|no-verify/],
    ['a chain it cannot verify', { code: 'SELF_SIGNED_CERT_IN_CHAIN' },
      /no-verify/],
    ['an expired certificate', { code: 'CERT_HAS_EXPIRED' }, /certificate/],
    ['a database that does not speak TLS',
      { message: 'The server does not support SSL connections' }, /DATABASE_SSL=off/],
    ['a database that insists on TLS',
      { message: 'no encryption: SSL required' }, /verify/],
    ['a host that does not resolve', { code: 'ENOTFOUND' }, /resolve|spelling/],
    ['nothing listening', { code: 'ECONNREFUSED' }, /listening/],
    ['a firewall', { code: 'ETIMEDOUT' }, /never answered|firewall/],
    ['a refused password', { code: '28P01' }, /password/],
    ['no such database', { code: '3D000' }, /no database by that name/],
    ['a schema that was never applied', { code: '42P01' }, /migrate|schema\.sql/],
  ];
  for (const [what, err, expected] of cases) {
    const said = explainConnectionError(err);
    check(`${what} is explained`, typeof said === 'string' && expected.test(said),
      (said ?? '(nothing)').slice(0, 72));
  }
  check('…and something unrecognised is not given a made-up explanation',
    explainConnectionError({ code: 'SOMETHING_NEW' }) === null,
    String(explainConnectionError({ code: 'SOMETHING_NEW' })));
}

section('The pool and any LISTEN client are built from one config');
{
  // A realtime path that negotiated TLS differently from the queries is a
  // very slow thing to find, so both must come from the same object.
  const mod = await withEnv({ DATABASE_URL: 'postgres://u:p@db.example.com/x',
    DATABASE_SSL: 'no-verify' });
  check('the pool exists', Boolean(mod.pool));
  check('…and the described TLS is the one the pool was built with',
    /NOT verified/.test(mod.describeSsl()), mod.describeSsl());
  // `require` is deliberately NOT a value here, and it fails loudly at
  // startup rather than quietly picking one of the two things it could mean
  // — libpq and node-postgres disagree about that.
  let threw = null;
  try {
    await withEnv({ DATABASE_URL: 'postgres://u:p@db.example.com/x',
      DATABASE_SSL: 'require' });
  } catch (err) { threw = err; }
  check('DATABASE_SSL=require is refused outright', threw !== null,
    threw ? 'threw' : 'accepted it');
  check('…naming the three values that are allowed',
    /off.*no-verify.*verify/.test(threw?.message ?? ''),
    (threw?.message ?? '').slice(0, 80));
  check('…and saying it is on purpose, so nobody "fixes" it',
    /on purpose/.test(threw?.message ?? ''));

  const nonsense = await (async () => {
    try {
      await withEnv({ DATABASE_URL: 'postgres://u:p@db.example.com/x',
        DATABASE_SSL: 'yes-please' });
      return null;
    } catch (err) { return err; }
  })();
  check('an unknown value is refused too, rather than silently defaulting',
    nonsense !== null, nonsense ? 'threw' : 'accepted it');
}

done('tls');
