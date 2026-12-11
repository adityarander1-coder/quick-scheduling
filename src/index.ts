// index.ts — Quick Scheduling Phase 1 backend.
// Auth: session cookie (httpOnly, sameSite=lax; secure=true only in production).
// Pages in public/ are static; / and /home.html get server-side auth routing.

import dotenv from 'dotenv';
dotenv.config();

import path from 'path';
import express, { Request, Response, NextFunction } from 'express';
import compression from 'compression';
import session from 'express-session';
import { ensureReady } from './db';
import { PGliteSessionStore, startSessionPruneTimer } from './sessionStore';
import authRouter from './routes/auth';
import usersRouter from './routes/users';
import departmentsRouter from './routes/departments';
import jobRolesRouter from './routes/jobRoles';
import candidatesRouter from './routes/candidates';

import invitesRouter from './routes/invites';
import institutionsRouter from './routes/institutions';
import scheduleRouter from './routes/schedule';
import requestFormRouter from './routes/requestForm';
import clarifyRouter from './routes/clarify';
import notificationsRouter from './routes/notifications';
import pushRouter from './routes/push';
import credentialsRouter from './routes/credentials';
import integrationsRouter from './routes/integrations';
import residencyRulesRouter from './routes/residencyRules';
import inboundRouter from './routes/inbound';
import { calendarFeedMeRouter, calendarFeedPublicRouter } from './routes/calendarFeed';
import { billingRouter, handleBillingWebhook, startBillingSync } from './routes/billing';
import { billingWriteGate } from './middleware/billing';
import { companyApprovalGate } from './middleware/companyApproval';

const app = express();

const PORT = Number(process.env.PORT || 3000);
const isProd = process.env.NODE_ENV === 'production';

app.set('trust proxy', 1); // Trust Render's reverse proxy so req.secure is true on HTTPS (required for the Secure session cookie).
app.disable('x-powered-by');
app.use(compression()); // Shrink pages before sending — faster downloads.
// Stripe webhook needs the raw body for signature verification — mount before express.json().
app.post('/api/billing/webhook', express.raw({ type: 'application/json' }), handleBillingWebhook);
// 15mb JSON limit so schedule-import files (base64 PDF/spreadsheet) fit.
app.use(express.json({ limit: '15mb' }));

let sessionSecret = process.env.SESSION_SECRET;
if (!sessionSecret) {
  sessionSecret =
    'dev-insecure-secret-change-me-' +
    (process.env.PORT || '3000');
  console.warn(
    '[session] SESSION_SECRET is not set — using an insecure dev default. Set SESSION_SECRET in .env (required in production).'
  );
}

app.use(
  session({
    name: 'qs.sid',
    store: new PGliteSessionStore(),
    secret: sessionSecret,
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      secure: isProd, // MUST be true in production (contract + PHASE1_NOTES.md)
      maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
    },
  })
);

if (!isProd) {
  console.warn(
    '[session] secure=false on the session cookie (local dev). In production set NODE_ENV=production so secure=true.'
  );
}

// A representative session is platform-only: it may use representative
// controls and logout, never company/workspace APIs (including public-token
// company endpoints reached with that cookie).
app.use('/api', (req: Request, res: Response, next: NextFunction) => {
  if (!req.session?.representativeId) {
    next();
    return;
  }
  const path = req.path || '/';
  const allowed =
    (req.method === 'POST' && path === '/auth/logout') ||
    path === '/auth/representative/me' ||
    path === '/auth/representative/change-password' ||
    path === '/auth/company-approvals' ||
    path.startsWith('/auth/company-approvals/') ||
    path === '/auth/company-accounts' ||
    path.startsWith('/auth/company-accounts/');
  if (allowed) {
    next();
    return;
  }
  res.status(403).json({ error: 'The representative account cannot access company workspaces.' });
});

app.use('/api/auth', authRouter);
// In-app mailbox webhook: provider secret, not a user session — mounted
// before the billing write gate so inbound mail is never blocked by it.
app.use('/api/inbound', inboundRouter);
// Company approval gate: a pre-existing session for a pending/rejected
// company cannot use the workspace. Auth and inbound webhooks above remain
// reachable; the gate itself exempts auth status/logout, representative
// approvals, representative bell reads, and switching back home.
app.use('/api', companyApprovalGate);
// Billing write gate: blocks POST/PUT/PATCH/DELETE for read_only, suspended,
// canceled, or trial-expired-without-card companies. Reads always pass.
app.use('/api', billingWriteGate);
app.use('/api/billing', billingRouter);
// Calendar feed "me" endpoints mount BEFORE the users router so
// /api/users/me/calendar-feed is not swallowed by a users pattern.
app.use('/api/users', calendarFeedMeRouter);
app.use('/api/users', usersRouter);
// Public .ics subscription feed — the token in the URL is the auth.
app.use('/api/calendar-feed', calendarFeedPublicRouter);
app.use('/api/departments', departmentsRouter);
app.use('/api/job-roles', jobRolesRouter);
app.use('/api/candidates', candidatesRouter);
app.use('/api/invites', invitesRouter);
app.use('/api/institutions', institutionsRouter);
// The request-form routes mount BEFORE the schedule router: their
// paths (/request-form..., /request-form-link) must not be swallowed
// by any schedule route pattern.
app.use('/api/schedule', clarifyRouter);
app.use('/api/schedule', requestFormRouter);
app.use('/api/schedule', scheduleRouter);
app.use('/api/notifications', notificationsRouter);
app.use('/api/push', pushRouter);
app.use('/api/credentials', credentialsRouter);
app.use('/api/integrations', integrationsRouter);
app.use('/api/residency-rules', residencyRulesRouter);

// Public-page privacy switch (Deepika, 2026-12-08): while testing, anonymous
// visitors see only the private-testing page. The full information page is
// preserved outside public/ at preserved/landing-information-page.html so it
// cannot be reached by guessing a static-file URL. To restore it later, set
// PUBLIC_INFORMATION_PAGE=enabled in the service environment and restart or
// redeploy; no file move or code change is needed.
const publicInformationPageEnabled =
  process.env.PUBLIC_INFORMATION_PAGE?.trim().toLowerCase() === 'enabled';

function sendPublicPage(res: Response): void {
  if (publicInformationPageEnabled) {
    res.sendFile(path.resolve(__dirname, '..', 'preserved', 'landing-information-page.html'));
    return;
  }
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.sendFile(path.resolve(__dirname, '..', 'public', 'private-testing.html'));
}

// GET / → /app.html when signed in, else the private/public page above.
app.get('/', (req: Request, res: Response) => {
  if (req.session?.representativeId) res.redirect('/representative.html');
  else if (req.session?.userId) res.redirect('/app.html');
  else sendPublicPage(res);
});

// Direct landing links get the same treatment; in private mode a signed-in
// user goes to the app instead of seeing the preserved information page.
app.get('/landing.html', (req: Request, res: Response) => {
  if (req.session?.representativeId && !publicInformationPageEnabled) res.redirect('/representative.html');
  else if (req.session?.userId && !publicInformationPageEnabled) res.redirect('/app.html');
  else sendPublicPage(res);
});

app.get('/representative.html', (req: Request, res: Response, next: NextFunction) => {
  if (!req.session?.representativeId || req.session?.userId || req.session?.companyId) {
    res.redirect('/login.html');
    return;
  }
  next();
});

// Guard logged-in pages server-side: anonymous visitors are bounced to /login.html.
// /apply.html is public (candidate intake); /team.html needs any login;
// /candidates.html needs owner/scheduler (checked again in the API).
app.get('/home.html', (req: Request, res: Response, next: NextFunction) => {
  if (req.session?.representativeId) { res.redirect('/representative.html'); return; }
  if (!req.session?.userId) {
    res.redirect('/login.html');
    return;
  }
  next();
});
app.get('/team.html', (req: Request, res: Response, next: NextFunction) => {
  if (req.session?.representativeId) { res.redirect('/representative.html'); return; }
  if (!req.session?.userId) {
    res.redirect('/login.html');
    return;
  }
  next();
});
app.get('/schedule.html', (req: Request, res: Response, next: NextFunction) => {
  if (req.session?.representativeId) { res.redirect('/representative.html'); return; }
  if (!req.session?.userId) {
    res.redirect('/login.html');
    return;
  }
  next();
});
app.get('/rotations.html', (req: Request, res: Response, next: NextFunction) => {
  if (req.session?.representativeId) { res.redirect('/representative.html'); return; }
  const role = req.session?.role;
  if (!req.session?.userId || (role !== 'owner' && role !== 'scheduler')) {
    res.redirect('/login.html');
    return;
  }
  next();
});
app.get('/history-view.html', (req: Request, res: Response, next: NextFunction) => {
  if (req.session?.representativeId) { res.redirect('/representative.html'); return; }
  // Frozen History copies (Deepika, 2026-11-17): read-only, login-based,
  // owner/scheduler like rotations.html. Department scoping is enforced
  // again by the history API itself.
  const role = req.session?.role;
  if (!req.session?.userId || (role !== 'owner' && role !== 'scheduler')) {
    res.redirect('/login.html');
    return;
  }
  next();
});
app.get('/settings.html', (req: Request, res: Response, next: NextFunction) => {
  if (req.session?.representativeId) { res.redirect('/representative.html'); return; }
  const role = req.session?.role;
  if (!req.session?.userId || (role !== 'owner' && role !== 'scheduler')) {
    res.redirect('/login.html');
    return;
  }
  next();
});
app.get('/app.html', (req: Request, res: Response, next: NextFunction) => {
  if (req.session?.representativeId) { res.redirect('/representative.html'); return; }
  // All signed-in roles may load app.html; the client renders per role
  // (owner/scheduler: admin view + My schedule switcher; employee: My schedule only).
  if (!req.session?.userId) {
    res.redirect('/login.html');
    return;
  }
  next();
});
app.get('/candidates.html', (req: Request, res: Response, next: NextFunction) => {
  if (req.session?.representativeId) { res.redirect('/representative.html'); return; }
  const role = req.session?.role;
  if (!req.session?.userId || (role !== 'owner' && role !== 'scheduler')) {
    res.redirect('/login.html');
    return;
  }
  next();
});

app.use(express.static(path.resolve(__dirname, '..', 'public'), {
  setHeaders: (res, filePath) => {
    // Never cache HTML — always fetch fresh so updates go live immediately.
    if (filePath.endsWith('.html')) {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    }
  },
}));

// JSON 404 for anything under /api not matched above.
app.use('/api', (_req: Request, res: Response) => {
  res.status(404).json({ error: 'Not found.' });
});

// Generic error handler — never leaks stack traces to clients.
app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
  console.error('[app] unhandled error:', err);
  res.status(err?.status || 500).json({ error: 'Something went wrong. Please try again.' });
});

async function main(): Promise<void> {
  await ensureReady(); // auto-runs pending migrations at boot
  const { runLearningCleanupOnce } = await import('./util/learningCleanup.js');
  await runLearningCleanupOnce(); // one-time: delete the poisoned 2026-11-10 learning example(s); no-op after first run
  startSessionPruneTimer(); // expired sessions pruned every 15 min, off the request path
  const { startPayrollScheduler } = await import('./util/payrollScheduler.js');
  startPayrollScheduler();
  const { startEmailPollScheduler } = await import('./util/emailPollScheduler.js');
  startEmailPollScheduler();
  const { startNotificationDispatcher } = await import('./util/notify.js');
  startNotificationDispatcher();
  const { startNotificationJobs } = await import('./util/notifyJobs.js');
  startNotificationJobs(); // Phase 2: daily digest + reminders + message bundles (15-min tick)
  startBillingSync(); // daily Stripe reconciliation + grace -> read_only -> suspended
  // Apply due scheduled role promotions on boot and daily.
  import('./routes/schedule.js').then(m => {
    m.applyDuePromotions();
    setInterval(() => m.applyDuePromotions(), 24 * 60 * 60 * 1000);
  }).catch(err => console.error('[app] promotions scheduler failed:', err));
  app.listen(PORT, () => {
    console.log(`[app] Quick Scheduling listening on http://localhost:${PORT}`);
  });
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[app] failed to start:', err);
    process.exit(1);
  });
}

export default app;
