const path = require('path');
const express = require('express');
const session = require('express-session');
const config = require('./config');
const graph = require('./services/graph');
const bt = require('./services/beyondtrust');
const scheduler = require('./services/scheduler');

const app = express();
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, '..', 'views'));
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, '..', 'public')));
app.use(
  session({
    secret: config.sessionSecret,
    resave: false,
    saveUninitialized: false,
    cookie: { httpOnly: true, sameSite: 'lax', maxAge: 8 * 3600 * 1000 },
  })
);

// locals for every view
app.use((req, res, next) => {
  res.locals.me = req.session.user || null;
  res.locals.flash = req.session.flash || null;
  delete req.session.flash;
  res.locals.path = req.path;
  res.locals.cfg = config;
  res.locals.mockEntra = graph.isMock;
  res.locals.mockBt = bt.isMock;
  res.locals.fmt = (d) => (d ? new Date(d).toLocaleString('en-GB', { timeZone: process.env.TZ_DISPLAY || 'Asia/Jakarta', hour12: false }) : '-');
  next();
});

app.use(require('./routes/auth'));
app.use(require('./routes/users'));
app.use(require('./routes/groups'));
app.use(require('./routes/jit'));
app.use(require('./routes/pam'));
app.use(require('./routes/requests'));
app.use(require('./routes/audit'));

app.use((req, res) => res.status(404).render('error', { title: 'Not found', message: 'Page not found' }));
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error(err);
  res.status(err.status || 500).render('error', { title: 'Error', message: err.message });
});

app.listen(config.port, () => {
  console.log(`IGA Bridge listening on http://localhost:${config.port}`);
  console.log(`  Entra ID   : ${graph.isMock ? 'MOCK' : 'LIVE (' + config.entra.tenantId + ')'}`);
  console.log(`  BeyondTrust: ${bt.isMock ? 'MOCK' : 'LIVE (' + config.bt.baseUrl + ', ' + config.bt.authMode + ')'}`);
  console.log(`  Approval   : ${config.approvalMode}`);
  scheduler.start();
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    await bt.signOutAll().catch(() => {});
    process.exit(0);
  });
}
