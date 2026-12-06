import * as http from 'http';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Logger } from './logger';
import { ProfileManager } from './profile-manager';
import { BotControls } from './bot-controls';
import config from './config.json';

export interface WebServerHooks {
  onRegenerateUser?: (userId: string) => Promise<{ harvested: number }>;
  onRegenerateAll?: () => Promise<{ harvested: number }>;
}

export class WebServer {
  private server: http.Server | null = null;
  private readonly activityStreams = new Set<http.ServerResponse>();

  constructor(
    private readonly logger: Logger,
    private readonly listServers: () => { id: string; name: string }[],
    private readonly getServer: (id: string) => { profileManager: ProfileManager; hooks?: WebServerHooks } | undefined,
    private readonly port = 3847
  ) {}

  public start(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => {
        this.handleRequest(req, res).catch(err => {
          this.logger.error('Web server uncaught error:', err);
          if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Internal server error' }));
          }
        });
      });

      this.server.on('error', (err: any) => {
        if (err.code === 'EADDRINUSE') {
          this.logger.warn(`Web GUI port ${this.port} is already in use. Retrying on ${this.port + 1}...`);
          this.server?.close();
          this.server?.listen(this.port + 1, '127.0.0.1', () => {
            this.logger.info(`Web GUI running at http://127.0.0.1:${this.port + 1}`);
            resolve();
          });
        } else {
          this.logger.error('Web GUI failed to start:', err);
          reject(err);
        }
      });

      this.server.listen(this.port, '127.0.0.1', () => {
        this.logger.info(`Web GUI dashboard running at http://127.0.0.1:${this.port}`);
        resolve();
      });
    });
  }

  public stop(): Promise<void> {
    for (const stream of this.activityStreams) stream.end();
    this.activityStreams.clear();
    return new Promise(resolve => {
      if (this.server) {
        this.server.close(() => resolve());
      } else {
        resolve();
      }
    });
  }

  private async parseJsonBody(req: http.IncomingMessage): Promise<any> {
    return new Promise((resolve, reject) => {
      let body = '';
      req.on('data', chunk => {
        body += chunk;
        if (body.length > 5 * 1024 * 1024) {
          reject(new Error('Payload too large'));
        }
      });
      req.on('end', () => {
        if (!body.trim()) return resolve({});
        try {
          resolve(JSON.parse(body));
        } catch (err) {
          reject(new Error('Invalid JSON payload'));
        }
      });
      req.on('error', reject);
    });
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const reqUrl = new URL(req.url || '/', 'http://localhost');
    const requestPath = reqUrl.pathname;
    const method = (req.method || 'GET').toUpperCase();

    const host = req.headers.host;
    const origin = req.headers.origin;
    const localHost = /^(localhost|127\.0\.0\.1)(:\d+)?$/i;
    if (!host || !localHost.test(host) || (origin && origin !== 'http://' + host)) {
      res.writeHead(403);
      res.end();
      return;
    }

    if (method === 'GET' && (requestPath === '/' || requestPath === '/index.html')) {
      const escape = (value: string) => value.replace(/[&<>]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[char]!));
      const servers = this.listServers().filter(server => /^\d+$/.test(server.id));
      const links = servers.map(server => `<li><a href="/servers/${server.id}/">${escape(server.name)}</a></li>`).join('');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(`<!doctype html><html lang="en"><meta charset="utf-8"><title>Discord Spy Bot</title><h1>Servers</h1>${links ? `<ul>${links}</ul>` : '<p>No servers available.</p>'}</html>`);
      return;
    }

    const route = requestPath.match(/^\/servers\/(\d+)(\/.*)$/);
    const server = route ? this.getServer(route[1]) : undefined;
    if (!route || !server) {
      res.writeHead(404);
      res.end();
      return;
    }
    const pathname = route[2];
    const { profileManager, hooks } = server;
    res.setHeader('Cache-Control', 'no-store');

    // -------------------------------------------------------------------------
    // API Routes
    // -------------------------------------------------------------------------

    if (method === 'GET' && (pathname === '/api/activity' || pathname === '/api/activity/stream')) {
      res.setHeader('Cache-Control', 'no-cache, no-store');
      if (pathname === '/api/activity') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(profileManager.activity.snapshot()));
      } else {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Connection': 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        res.flushHeaders();
        this.activityStreams.add(res);
        let previous = '';
        const publish = () => {
          if (!this.getServer(route[1])) { res.end(); return; }
          const serialized = JSON.stringify(profileManager.activity.snapshot());
          if (serialized !== previous) {
            res.write('event: activity\ndata: ' + serialized + '\n\n');
            previous = serialized;
          }
        };
        publish();
        const updates = setInterval(publish, 500);
        const heartbeat = setInterval(() => res.write(': heartbeat\n\n'), 15000);
        res.on('close', () => {
          clearInterval(updates);
          clearInterval(heartbeat);
          this.activityStreams.delete(res);
        });
      }
      return;
    }

    // Settings and credentials are separate from exportable profiles.
    const tokenRoute = pathname.match(/^\/api\/profiles\/([^/]+)\/bot-token$/);
    if (pathname === '/api/goal' || tokenRoute) {
      res.setHeader('Cache-Control', 'no-store');
      try {
        const controls = profileManager.controls;
        let result: any;
        if (pathname === '/api/goal') {
          if (method === 'GET') result = controls.getGoal();
          else if (method === 'PUT') result = controls.setGoal(await this.parseJsonBody(req));
          else { res.writeHead(405); res.end(); return; }
        } else {
          const userId = tokenRoute![1];
          const profile = profileManager.getProfile(userId);
          if (!profile) { res.writeHead(404); res.end(JSON.stringify({ error: 'Profile not found' })); return; }
          if (method === 'GET') result = { configured: controls.hasToken(userId) };
          else if (method === 'DELETE') { controls.removeToken(userId); result = { configured: false }; }
          else if (method === 'PUT') {
            const body = await this.parseJsonBody(req);
            await controls.setToken(userId, body.token);
            profileManager.updateProfile(userId, { isBot: true });
            result = { configured: true };
          } else { res.writeHead(405); res.end(); return; }
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: (err as Error).message }));
      }
      return;
    }

    // GET /api/stats
    if (method === 'GET' && pathname === '/api/stats') {
      const stats = profileManager.getStats();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(stats));
      return;
    }

    // GET /api/export
    if (method === 'GET' && pathname === '/api/export') {
      const profiles = profileManager.getAllProfiles();
      const payload = {
        version: 2,
        exportedAt: Date.now(),
        profiles: Object.fromEntries(profiles.map(p => [p.userId, p])),
      };
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Disposition': 'attachment; filename="profiles-export.json"',
      });
      res.end(JSON.stringify(payload, null, 2));
      return;
    }

    // GET /api/profiles - list all
    if (method === 'GET' && pathname === '/api/profiles') {
      const profiles = profileManager.getAllProfiles();
      const stats = profileManager.getStats();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ stats, profiles }));
      return;
    }

    // POST /api/profiles/regenerate-all
    if (method === 'POST' && pathname === '/api/profiles/regenerate-all') {
      let harvested = 0;
      if (hooks?.onRegenerateAll) {
        try {
          const res = await hooks?.onRegenerateAll();
          harvested = res?.harvested ?? 0;
        } catch (hErr: any) {
          this.logger.warn('Server harvest error during regenerate-all:', hErr);
        }
      }
      const result = profileManager.regenerateAllProfiles();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, ...result, serverMessagesHarvested: harvested }));
      return;
    }

    // POST /api/profiles/create
    if (method === 'POST' && pathname === '/api/profiles/create') {
      const body = await this.parseJsonBody(req);
      const userId = String(body.userId || '').trim();
      const username = String(body.username || '').trim();
      const isBot = Boolean(body.isBot);

      if (!userId || !username) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'User ID and Username are required' }));
        return;
      }

      if (Array.isArray(body.messages)) {
        for (const m of body.messages) {
          if (typeof m === 'string') profileManager.cacheMessage(userId, m);
        }
      }

      const created = profileManager.getOrBuildProfile(userId, username, [], isBot);
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, profile: created }));
      return;
    }

    // Single Profile Routes matching /api/profiles/:id
    const singleProfileMatch = pathname.match(/^\/api\/profiles\/([^/]+)$/);
    if (singleProfileMatch) {
      const userId = decodeURIComponent(singleProfileMatch[1]);

      if (method === 'GET') {
        const profile = profileManager.getProfile(userId);
        if (!profile) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Profile not found' }));
          return;
        }
        const cachedMessages = profileManager.getCachedMessages(userId);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ profile, cachedMessages }));
        return;
      }

      if (method === 'PUT') {
        const body = await this.parseJsonBody(req);
        let updated;
        try {
          updated = profileManager.updateProfile(userId, body);
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: (err as Error).message }));
          return;
        }
        if (!updated) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Profile not found' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, profile: updated }));
        return;
      }

      if (method === 'DELETE') {
        profileManager.controls.removeToken(userId);
        const deleted = profileManager.deleteProfile(userId);
        if (!deleted) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Profile not found' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, message: 'Profile deleted' }));
        return;
      }
    }

    const resetMatch = pathname.match(/^\/api\/profiles\/([^/]+)\/reset-customizations$/);
    if (method === 'POST' && resetMatch) {
      const profile = profileManager.resetCustomizations(resetMatch[1]);
      res.writeHead(profile ? 200 : 404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(profile ? { success: true, profile } : { error: 'Profile not found' }));
      return;
    }

    // POST /api/profiles/:id/regenerate
    const regenMatch = pathname.match(/^\/api\/profiles\/([^/]+)\/regenerate$/);
    if (method === 'POST' && regenMatch) {
      const userId = decodeURIComponent(regenMatch[1]);
      let harvested = 0;
      if (hooks?.onRegenerateUser) {
        try {
          const res = await hooks?.onRegenerateUser(userId);
          harvested = res?.harvested ?? 0;
        } catch (hErr: any) {
          this.logger.warn(`Server harvest error during regenerate for ${userId}:`, hErr);
        }
      }
      const regenerated = profileManager.regenerateProfile(userId);
      if (!regenerated) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Profile not found' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          success: true,
          profile: regenerated,
          serverMessagesHarvested: harvested,
        })
      );
      return;
    }

    // Messages Routes: /api/profiles/:id/messages
    const messagesMatch = pathname.match(/^\/api\/profiles\/([^/]+)\/messages$/);
    if (messagesMatch) {
      const userId = decodeURIComponent(messagesMatch[1]);

      if (method === 'GET') {
        const cachedMessages = profileManager.getCachedMessages(userId);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ userId, messages: cachedMessages }));
        return;
      }

      if (method === 'POST') {
        const body = await this.parseJsonBody(req);
        const content = String(body.message || body.content || '').trim();
        if (!content) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Message content is required' }));
          return;
        }
        profileManager.cacheMessage(userId, content);
        const cachedMessages = profileManager.getCachedMessages(userId);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, messages: cachedMessages }));
        return;
      }

      if (method === 'DELETE') {
        profileManager.clearCachedMessages(userId);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, messages: [] }));
        return;
      }
    }

    // DELETE /api/profiles/:id/messages/:index
    const deleteMessageMatch = pathname.match(/^\/api\/profiles\/([^/]+)\/messages\/(\d+)$/);
    if (method === 'DELETE' && deleteMessageMatch) {
      const userId = decodeURIComponent(deleteMessageMatch[1]);
      const index = parseInt(deleteMessageMatch[2], 10);
      const ok = profileManager.deleteCachedMessage(userId, index);
      if (!ok) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Message index not found' }));
        return;
      }
      const cachedMessages = profileManager.getCachedMessages(userId);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, messages: cachedMessages }));
      return;
    }

    // -------------------------------------------------------------------------
    // Frontend HTML Single-Page Application
    // -------------------------------------------------------------------------
    if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(this.renderHtml());
      return;
    }

    // 404 for unhandled routes
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  }

  private renderHtml(): string {
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Discord Spy Bot — Profile Studio</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;500;600;700&family=Plus+Jakarta+Sans:wght@400;500;600;700;800&display=swap" rel="stylesheet">
  <style>
    :root {
      --bg-base: #0a0d14;
      --bg-surface: #111726;
      --bg-card: #161f33;
      --bg-card-hover: #1b2640;
      --bg-input: #0d1322;
      --border: #232f48;
      --border-focus: #5865f2;
      --text: #f1f5f9;
      --text-muted: #94a3b8;
      --text-dim: #64748b;
      --primary: #5865f2;
      --primary-hover: #4752c4;
      --accent: #06b6d4;
      --accent-glow: rgba(6, 182, 212, 0.25);
      --success: #10b981;
      --warning: #f59e0b;
      --danger: #ef4444;
      --radius-sm: 6px;
      --radius-md: 10px;
      --radius-lg: 16px;
      --shadow: 0 10px 30px -10px rgba(0, 0, 0, 0.6);
    }

    * {
      box-sizing: border-box;
      margin: 0;
      padding: 0;
    }

    body {
      background-color: var(--bg-base);
      color: var(--text);
      font-family: 'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, sans-serif;
      min-height: 100vh;
      display: flex;
      flex-direction: column;
      line-height: 1.5;
    }

    /* Top navigation header */
    header {
      background: rgba(17, 23, 38, 0.85);
      backdrop-filter: blur(12px);
      border-bottom: 1px solid var(--border);
      position: sticky;
      top: 0;
      z-index: 40;
      padding: 1rem 2rem;
    }

    .header-container {
      max-width: 1400px;
      margin: 0 auto;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 1.5rem;
      flex-wrap: wrap;
    }

    .brand {
      display: flex;
      align-items: center;
      gap: 0.85rem;
    }

    .brand-logo {
      width: 40px;
      height: 40px;
      background: linear-gradient(135deg, var(--primary), var(--accent));
      border-radius: 12px;
      display: grid;
      place-items: center;
      font-size: 1.25rem;
      box-shadow: 0 0 20px rgba(88, 101, 242, 0.4);
    }

    .brand-title {
      font-size: 1.2rem;
      font-weight: 800;
      letter-spacing: -0.02em;
      display: flex;
      align-items: center;
      gap: 0.6rem;
    }

    .badge-studio {
      background: rgba(88, 101, 242, 0.15);
      color: #818cf8;
      border: 1px solid rgba(88, 101, 242, 0.3);
      padding: 0.15rem 0.5rem;
      font-size: 0.72rem;
      font-weight: 700;
      border-radius: 20px;
      text-transform: uppercase;
      letter-spacing: 0.05em;
    }

    .header-actions {
      display: flex;
      align-items: center;
      gap: 0.75rem;
    }

    /* Buttons */
    .btn {
      display: inline-flex;
      align-items: center;
      gap: 0.5rem;
      font-family: inherit;
      font-size: 0.85rem;
      font-weight: 600;
      padding: 0.55rem 1rem;
      border-radius: var(--radius-sm);
      border: 1px solid transparent;
      cursor: pointer;
      transition: all 0.18s ease;
      text-decoration: none;
    }

    .btn-primary {
      background: var(--primary);
      color: white;
    }
    .btn-primary:hover {
      background: var(--primary-hover);
      box-shadow: 0 0 15px rgba(88, 101, 242, 0.35);
    }

    .btn-secondary {
      background: var(--bg-card);
      color: var(--text);
      border-color: var(--border);
    }
    .btn-secondary:hover {
      background: var(--bg-card-hover);
      border-color: #3b4d70;
    }

    .btn-accent {
      background: rgba(6, 182, 212, 0.12);
      color: #38bdf8;
      border-color: rgba(6, 182, 212, 0.3);
    }
    .btn-accent:hover {
      background: rgba(6, 182, 212, 0.22);
      box-shadow: 0 0 15px var(--accent-glow);
    }

    .btn-danger {
      background: rgba(239, 68, 68, 0.12);
      color: #f87171;
      border-color: rgba(239, 68, 68, 0.3);
    }
    .btn-danger:hover {
      background: rgba(239, 68, 68, 0.22);
    }

    .btn-sm {
      padding: 0.35rem 0.65rem;
      font-size: 0.78rem;
    }

    /* Main container */
    main {
      max-width: 1400px;
      margin: 0 auto;
      padding: 2rem;
      width: 100%;
      flex: 1;
    }

    /* Stats strip */
    .stats-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
      gap: 1rem;
      margin-bottom: 2rem;
    }

    .stat-card {
      background: var(--bg-surface);
      border: 1px solid var(--border);
      border-radius: var(--radius-md);
      padding: 1.25rem;
      display: flex;
      align-items: center;
      gap: 1rem;
      box-shadow: var(--shadow);
    }

    .stat-icon {
      width: 44px;
      height: 44px;
      border-radius: 10px;
      display: grid;
      place-items: center;
      font-size: 1.3rem;
      background: rgba(255, 255, 255, 0.04);
      border: 1px solid rgba(255, 255, 255, 0.08);
    }

    .stat-info h4 {
      font-size: 0.75rem;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--text-dim);
      margin-bottom: 0.2rem;
    }

    .stat-info .stat-value {
      font-size: 1.6rem;
      font-weight: 800;
      color: var(--text);
      font-family: 'JetBrains Mono', monospace;
    }

    /* Filter & Search Bar */
    .toolbar {
      background: var(--bg-surface);
      border: 1px solid var(--border);
      border-radius: var(--radius-md);
      padding: 1rem;
      margin-bottom: 1.75rem;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 1rem;
      flex-wrap: wrap;
    }

    .search-box {
      flex: 1;
      min-width: 260px;
      position: relative;
    }

    .search-input {
      width: 100%;
      background: var(--bg-input);
      border: 1px solid var(--border);
      color: var(--text);
      font-family: inherit;
      font-size: 0.9rem;
      padding: 0.6rem 1rem 0.6rem 2.4rem;
      border-radius: var(--radius-sm);
      outline: none;
      transition: all 0.15s ease;
    }
    .search-input:focus {
      border-color: var(--border-focus);
      box-shadow: 0 0 0 2px rgba(88, 101, 242, 0.2);
    }

    .search-icon {
      position: absolute;
      left: 0.85rem;
      top: 50%;
      transform: translateY(-50%);
      color: var(--text-dim);
      font-size: 0.9rem;
    }

    .filter-group {
      display: flex;
      align-items: center;
      gap: 0.5rem;
      flex-wrap: wrap;
    }

    .pill-btn {
      background: transparent;
      border: 1px solid var(--border);
      color: var(--text-muted);
      padding: 0.4rem 0.8rem;
      border-radius: 20px;
      font-size: 0.8rem;
      font-weight: 600;
      cursor: pointer;
      transition: all 0.15s ease;
    }
    .pill-btn:hover {
      border-color: #3b4d70;
      color: var(--text);
    }
    .pill-btn.active {
      background: rgba(88, 101, 242, 0.15);
      border-color: var(--primary);
      color: #a5b4fc;
    }

    .sort-select {
      background: var(--bg-input);
      border: 1px solid var(--border);
      color: var(--text);
      font-family: inherit;
      font-size: 0.82rem;
      font-weight: 500;
      padding: 0.45rem 0.8rem;
      border-radius: var(--radius-sm);
      outline: none;
      cursor: pointer;
    }

    /* Profiles Grid */
    .profiles-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(380px, 1fr));
      gap: 1.5rem;
    }

    .card {
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: var(--radius-md);
      padding: 1.35rem;
      display: flex;
      flex-direction: column;
      gap: 1.1rem;
      transition: all 0.2s ease;
      box-shadow: var(--shadow);
      position: relative;
    }
    .card:hover {
      border-color: #3b4d70;
      transform: translateY(-2px);
    }

    .card-header {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 0.75rem;
    }

    .user-info {
      display: flex;
      align-items: center;
      gap: 0.85rem;
    }

    .avatar-bubble {
      width: 44px;
      height: 44px;
      border-radius: 12px;
      background: linear-gradient(135deg, #2c3858, #1e263d);
      border: 1px solid #3b4d70;
      display: grid;
      place-items: center;
      font-weight: 700;
      font-size: 1.1rem;
      color: #93c5fd;
      flex-shrink: 0;
    }

    .user-names h3 {
      font-size: 1.05rem;
      font-weight: 700;
      color: var(--text);
      display: flex;
      align-items: center;
      gap: 0.4rem;
    }

    .badge-bot {
      background: #5865f2;
      color: white;
      font-size: 0.62rem;
      padding: 0.1rem 0.35rem;
      border-radius: 4px;
      font-weight: 700;
      letter-spacing: 0.05em;
    }

    .user-id {
      font-size: 0.75rem;
      font-family: 'JetBrains Mono', monospace;
      color: var(--text-dim);
    }

    /* Badges & Tags */
    .badge-row {
      display: flex;
      align-items: center;
      gap: 0.4rem;
      flex-wrap: wrap;
    }

    .badge {
      display: inline-flex;
      align-items: center;
      gap: 0.3rem;
      font-size: 0.72rem;
      font-weight: 600;
      padding: 0.25rem 0.55rem;
      border-radius: 4px;
      border: 1px solid transparent;
    }

    .badge-length {
      background: rgba(14, 165, 233, 0.12);
      color: #38bdf8;
      border-color: rgba(14, 165, 233, 0.25);
    }

    .badge-tone {
      background: rgba(168, 85, 247, 0.12);
      color: #c084fc;
      border-color: rgba(168, 85, 247, 0.25);
    }

    .trait-badge {
      font-size: 0.7rem;
      background: rgba(255, 255, 255, 0.03);
      color: var(--text-muted);
      border: 1px solid var(--border);
      padding: 0.18rem 0.45rem;
      border-radius: 4px;
    }
    .trait-badge.active {
      background: rgba(16, 185, 129, 0.1);
      color: #34d399;
      border-color: rgba(16, 185, 129, 0.3);
    }

    /* Section rows inside card */
    .section-block {
      display: flex;
      flex-direction: column;
      gap: 0.35rem;
    }

    .section-title {
      font-size: 0.72rem;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--text-dim);
    }

    .tags-container {
      display: flex;
      flex-wrap: wrap;
      gap: 0.35rem;
    }

    .tag-chip {
      font-size: 0.72rem;
      font-family: 'JetBrains Mono', monospace;
      padding: 0.18rem 0.45rem;
      border-radius: 4px;
      background: var(--bg-surface);
      border: 1px solid var(--border);
      color: #cbd5e1;
    }

    .tag-slang {
      border-color: rgba(245, 158, 11, 0.25);
      color: #fde68a;
      background: rgba(245, 158, 11, 0.06);
    }

    .tag-vocab {
      border-color: rgba(6, 182, 212, 0.25);
      color: #a5f3fc;
      background: rgba(6, 182, 212, 0.06);
    }

    .tag-emoji {
      font-size: 0.95rem;
      background: transparent;
      border: none;
      padding: 0 0.2rem;
    }

    /* Example messages preview */
    .examples-box {
      background: var(--bg-input);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      padding: 0.65rem 0.85rem;
      max-height: 120px;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 0.45rem;
    }

    .example-line {
      font-size: 0.78rem;
      color: var(--text-muted);
      border-left: 2px solid var(--primary);
      padding-left: 0.5rem;
      line-height: 1.35;
      font-style: italic;
    }

    /* Card footer actions */
    .card-footer {
      border-top: 1px solid var(--border);
      padding-top: 1rem;
      margin-top: auto;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.5rem;
    }

    .footer-meta {
      font-size: 0.72rem;
      color: var(--text-dim);
    }

    .card-actions {
      display: flex;
      align-items: center;
      gap: 0.4rem;
    }

    .activity-panel {
      display: block;
      margin-bottom: 1.5rem;
      min-width: 0;
    }
    .activity-heading {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 0.75rem;
    }
    .activity-feed {
      max-height: 440px;
      overflow-y: auto;
      overscroll-behavior: contain;
      margin-top: 1rem;
    }
    .activity-entry {
      padding: 1rem 0;
      border-top: 1px solid var(--border);
      overflow-wrap: anywhere;
    }
    .activity-entry p { margin: 0.4rem 0; }
    .activity-meta { color: var(--text-muted); font-size: 0.8rem; }
    .activity-draft {
      white-space: pre-wrap;
      font-family: inherit;
      background: var(--bg-input);
      border-radius: var(--radius-sm);
      padding: 0.75rem;
      margin-top: 0.75rem;
    }

    /* Modals */
    .modal-overlay {
      position: fixed;
      inset: 0;
      background: rgba(0, 0, 0, 0.75);
      backdrop-filter: blur(8px);
      z-index: 100;
      display: none;
      place-items: center;
      padding: 1.5rem;
    }
    .modal-overlay.open {
      display: grid;
    }

    .modal {
      background: var(--bg-surface);
      border: 1px solid var(--border);
      border-radius: var(--radius-lg);
      width: 100%;
      max-width: 720px;
      max-height: calc(100vh - 3rem);
      max-height: calc(100dvh - 3rem);
      min-height: 0;
      display: flex;
      flex-direction: column;
      box-shadow: 0 25px 50px -12px rgba(0, 0, 0, 0.8);
      overflow: hidden;
    }

    .modal > form {
      display: flex;
      flex-direction: column;
      flex: 1 1 auto;
      min-height: 0;
      overflow: hidden;
    }

    .modal-header, .modal-footer {
      flex-shrink: 0;
    }

    .modal-header {
      padding: 1.25rem 1.75rem;
      border-bottom: 1px solid var(--border);
      display: flex;
      align-items: center;
      justify-content: space-between;
    }

    .modal-header h2 {
      font-size: 1.15rem;
      font-weight: 700;
      color: var(--text);
    }

    .close-btn {
      background: transparent;
      border: none;
      color: var(--text-dim);
      font-size: 1.3rem;
      cursor: pointer;
      line-height: 1;
    }
    .close-btn:hover {
      color: var(--text);
    }

    .modal-body {
      flex: 1 1 auto;
      min-height: 0;
      overscroll-behavior-y: contain;
      padding: 1.75rem;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 1.25rem;
    }

    .modal-body > * {
      flex-shrink: 0;
    }

    [hidden] { display: none !important; }

    .form-group {
      display: flex;
      flex-direction: column;
      gap: 0.4rem;
    }

    .form-label {
      font-size: 0.8rem;
      font-weight: 600;
      color: var(--text-muted);
    }

    .form-input, .form-select, .form-textarea {
      width: 100%;
      background: var(--bg-input);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      color: var(--text);
      font-family: inherit;
      font-size: 0.88rem;
      padding: 0.6rem 0.85rem;
      outline: none;
      transition: all 0.15s ease;
    }
    .form-input:focus, .form-select:focus, .form-textarea:focus {
      border-color: var(--border-focus);
      box-shadow: 0 0 0 2px rgba(88, 101, 242, 0.2);
    }

    .form-textarea {
      min-height: 80px;
      resize: vertical;
    }

    .checkbox-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
      gap: 0.75rem;
      background: var(--bg-card);
      padding: 1rem;
      border-radius: var(--radius-sm);
      border: 1px solid var(--border);
    }

    .checkbox-label {
      display: flex;
      align-items: center;
      gap: 0.5rem;
      font-size: 0.82rem;
      color: var(--text);
      cursor: pointer;
    }

    .modal-footer {
      flex-wrap: wrap;
      padding: 1.25rem 1.75rem;
      border-top: 1px solid var(--border);
      display: flex;
      align-items: center;
      justify-content: flex-end;
      gap: 0.75rem;
      background: var(--bg-base);
    }

    /* Message list inside inspect modal */
    .message-list {
      display: flex;
      flex-direction: column;
      gap: 0.5rem;
      max-height: 420px;
      overflow-y: auto;
    }

    .message-item {
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      padding: 0.75rem 1rem;
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 0.75rem;
      font-size: 0.85rem;
    }

    .message-text {
      flex: 1;
      word-break: break-word;
    }

    /* Toast notification */
    .toast-container {
      position: fixed;
      bottom: 2rem;
      right: 2rem;
      z-index: 150;
      display: flex;
      flex-direction: column;
      gap: 0.6rem;
    }

    .toast {
      background: var(--bg-surface);
      border: 1px solid var(--border);
      border-left: 4px solid var(--primary);
      padding: 0.85rem 1.25rem;
      border-radius: var(--radius-sm);
      color: var(--text);
      font-size: 0.85rem;
      font-weight: 500;
      box-shadow: 0 10px 25px -5px rgba(0, 0, 0, 0.7);
      animation: slideIn 0.25s ease forwards;
    }
    .toast.success { border-left-color: var(--success); }
    .toast.error { border-left-color: var(--danger); }

    @keyframes slideIn {
      from { transform: translateX(100%); opacity: 0; }
      to { transform: translateX(0); opacity: 1; }
    }

    /* Empty state */
    .empty-state {
      text-align: center;
      padding: 4rem 2rem;
      color: var(--text-dim);
      grid-column: 1 / -1;
    }
  </style>
</head>
<body>

  <!-- Top Bar -->
  <header>
    <div class="header-container">
      <div class="brand">
        <div class="brand-logo">🕵️</div>
        <div>
          <div class="brand-title">
            Discord Spy Bot
            <span class="badge-studio">Profile Studio</span>
          </div>
        </div>
      </div>

      <div class="header-actions">
        <a class="btn btn-secondary" href="/">Servers</a>
        <button class="btn btn-secondary" onclick="exportProfiles()">
          📥 Export JSON
        </button>
        <button class="btn btn-accent" onclick="regenerateAllProfiles()">
          ⚡ Regenerate All
        </button>
        <button class="btn btn-primary" onclick="openNewProfileModal()">
          ➕ Add Profile
        </button>
      </div>
    </div>
  </header>

  <!-- Main Body -->
  <main>
    <section class="stat-card" style="display: block; margin-bottom: 1.5rem;">
      <form onsubmit="saveGlobalGoal(event)">
        <label class="form-label" for="globalGoal">Global goal</label>
        <p>When enabled, this goal drives every generated reply. Each persona actively pursues the next useful step in their own voice.</p>
        <textarea class="form-textarea" id="globalGoal" maxlength="4000" placeholder="e.g. Get everyone excited about Friday’s game night"></textarea>
        <div style="display: flex; flex-wrap: wrap; gap: 1rem; margin-top: 0.75rem; align-items: center;">
          <label class="checkbox-label"><input type="checkbox" id="globalGoalEnabled"> Enable goal</label>
          <button type="submit" class="btn btn-primary" id="saveGoalButton">Save goal</button>
          <span id="goalStatus" role="status"></span>
        </div>
      </form>
    </section>
    <section class="stat-card activity-panel" aria-labelledby="activityTitle">
      <div class="activity-heading">
        <h2 id="activityTitle">Live activity preview</h2>
        <div style="display: flex; align-items: center; gap: 0.75rem;">
          <span class="activity-meta" id="activityConnection" role="status">Connecting…</span>
          <button type="button" class="btn btn-secondary btn-sm" id="pauseActivity" onclick="toggleActivityPause()" aria-pressed="false">Pause preview</button>
        </div>
      </div>
      <p class="activity-meta">Live status, brief model-generated decision summaries, active goals, context counts, and drafted replies. Private model reasoning is not displayed. Updates appear while the bot is running.</p>
      <div class="activity-feed" id="activityFeed"><p class="activity-meta">Waiting for bot activity…</p></div>
    </section>
    <!-- Stats Strip -->
    <div class="stats-grid" id="statsGrid">
      <div class="stat-card">
        <div class="stat-icon">👥</div>
        <div class="stat-info">
          <h4>Total Profiles</h4>
          <div class="stat-value" id="statTotalProfiles">-</div>
        </div>
      </div>
      <div class="stat-card">
        <div class="stat-icon">💬</div>
        <div class="stat-info">
          <h4>Cached Messages</h4>
          <div class="stat-value" id="statTotalMessages">-</div>
        </div>
      </div>
      <div class="stat-card">
        <div class="stat-icon">👤</div>
        <div class="stat-info">
          <h4>Human Chatters</h4>
          <div class="stat-value" id="statHumans">-</div>
        </div>
      </div>
      <div class="stat-card">
        <div class="stat-icon">🤖</div>
        <div class="stat-info">
          <h4>Bot Targets</h4>
          <div class="stat-value" id="statBots">-</div>
        </div>
      </div>
    </div>

    <!-- Filter & Search Toolbar -->
    <div class="toolbar">
      <div class="search-box">
        <span class="search-icon">🔍</span>
        <input type="text" class="search-input" id="searchInput" placeholder="Search by username or user ID..." oninput="handleSearch()">
      </div>

      <div class="filter-group">
        <button class="pill-btn active" id="filterAll" onclick="setFilter('all')">All</button>
        <button class="pill-btn" id="filterHumans" onclick="setFilter('humans')">Humans</button>
        <button class="pill-btn" id="filterBots" onclick="setFilter('bots')">Bots</button>

        <select class="sort-select" id="sortSelect" onchange="renderProfiles()">
          <option value="recent">Recently Updated</option>
          <option value="messages">Message Count</option>
          <option value="name">Name (A-Z)</option>
          <option value="words">Avg Words (High to Low)</option>
        </select>
      </div>
    </div>

    <!-- Profiles Grid -->
    <div class="profiles-grid" id="profilesGrid">
      <!-- Injected by JavaScript -->
    </div>
  </main>

  <!-- Edit Profile Modal -->
  <div class="modal-overlay" id="editModalOverlay">
    <div class="modal">
      <div class="modal-header">
        <h2 id="editModalTitle">Edit User Profile</h2>
        <button class="close-btn" onclick="closeEditModal()">&times;</button>
      </div>
      <form id="editProfileForm" onsubmit="handleEditSubmit(event)">
        <div class="modal-body">
          <input type="hidden" id="editUserId">

          <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 1rem;">
            <div class="form-group">
              <label class="form-label">Username / Display Name</label>
              <input type="text" class="form-input" id="editUsername" required>
            </div>
            <div class="form-group">
              <label class="form-label">Typical Message Length</label>
              <select class="form-select" id="editTypicalLength">
                <option value="very short (1–4 words)">very short (1–4 words)</option>
                <option value="short (5–12 words)">short (5–12 words)</option>
                <option value="medium (13–25 words)">medium (13–25 words)</option>
                <option value="long (26+ words)">long (26+ words)</option>
              </select>
            </div>
          </div>

          <div class="form-group" id="botTokenControls">
            <label class="form-label" for="editBotToken">Alternative bot token</label>
            <p>Add this bot’s token to send as its actual Discord user ID. A matching token also marks an older cached profile as a bot. The bot must have access to the channel. Leave blank to keep the saved token. Token changes are saved separately below.</p>
            <input class="form-input" type="password" id="editBotToken" autocomplete="new-password" placeholder="Bot token (never shown after saving)">
            <span id="botTokenStatus" role="status"></span>
            <div style="display: flex; flex-wrap: wrap; gap: 0.75rem;">
              <button type="button" class="btn btn-secondary" onclick="saveBotToken()">Validate &amp; save token</button>
              <button type="button" class="btn btn-secondary" onclick="removeBotToken()">Remove token</button>
            </div>
          </div>
          <div class="form-group">
            <label class="form-label">Tone & Temperament</label>
            <input type="text" class="form-input" id="editTone" placeholder="e.g. casual / conversational">
          </div>

<p>Saved edits are preserved when profiles are regenerated. Reset to learn these settings from cached messages again.</p>
<div class="form-group"><label class="form-label" for="editAvgWords">Average words</label><input class="form-input" type="number" min="1" max="2000" required id="editAvgWords"></div>
<div class="form-group"><label class="form-label" for="editMaxObservedWords">Maximum words</label><input class="form-input" type="number" min="1" max="2000" required id="editMaxObservedWords"></div>
<div class="form-group"><label class="form-label" for="editCustomInstructions">Persona changes (override learned habits)</label><textarea class="form-textarea" id="editCustomInstructions" placeholder="Act like this user, but be more optimistic, love gardening, and use proper capitalization. Everything else stays in their usual voice." maxlength="4000"></textarea></div>
<div class="form-group"><label class="form-label" for="editLaughterStyle">Laughter styles (one per line)</label><textarea class="form-textarea" id="editLaughterStyle" maxlength="4000"></textarea></div>
<div class="form-group"><label class="form-label" for="editCustomEmojis">Discord custom emojis (one per line)</label><textarea class="form-textarea" id="editCustomEmojis" maxlength="4000"></textarea></div>
<div class="checkbox-grid"><label class="checkbox-label"><input type="checkbox" id="editUsesEmoji"> Use emojis</label><label class="checkbox-label"><input type="checkbox" id="editMarkdownCode"> Markdown code</label><label class="checkbox-label"><input type="checkbox" id="editStrikethrough"> Strikethrough</label><label class="checkbox-label"><input type="checkbox" id="editBoldOrItalics"> Bold / italics</label><label class="checkbox-label"><input type="checkbox" id="editSpoilers"> Spoilers</label><label class="checkbox-label"><input type="checkbox" id="editKeysmash"> Keysmash</label><label class="checkbox-label"><input type="checkbox" id="editSendsMultiLine"> Multiple lines</label></div><div class="form-group"><label class="form-label" for="editAvgLines">Average lines per message</label><input class="form-input" type="number" id="editAvgLines" min="1" max="20" step="0.1" required></div><button type="button" class="btn btn-sm" onclick="resetCustomizations()">Reset customizations</button>
          <!-- Typing Habits Toggles -->
          <div class="form-group">
            <label class="form-label">Typing & Stylistic Habits</label>
            <div class="checkbox-grid">
              <label class="checkbox-label">
                <input type="checkbox" id="editAllLowercase"> All Lowercase
              </label>
              <label class="checkbox-label">
                <input type="checkbox" id="editCapitalisesFirst"> Capitalizes First Letter
              </label>
              <label class="checkbox-label">
                <input type="checkbox" id="editOmitsApostrophes"> Omits Apostrophes (dont, im)
              </label>
              <label class="checkbox-label">
                <input type="checkbox" id="editUsesShorthand"> Uses Shorthand (u, ur, rn)
              </label>
              <label class="checkbox-label">
                <input type="checkbox" id="editUsesCapsEmphasis"> Uses Caps Emphasis (WHAT, LMAO)
              </label>
              <label class="checkbox-label">
                <input type="checkbox" id="editIsBot"> Is Bot Persona
              </label>
            </div>
          </div>

          <!-- Punctuation Breakdown -->
          <div class="form-group">
            <label class="form-label">Punctuation Tendencies</label>
            <div class="checkbox-grid">
              <label class="checkbox-label">
                <input type="checkbox" id="editTrailingPeriods"> Uses Trailing Periods (.)
              </label>
              <label class="checkbox-label">
                <input type="checkbox" id="editExclamation"> Uses Exclamation Marks (!)
              </label>
              <label class="checkbox-label">
                <input type="checkbox" id="editQuestionMarks"> Frequently Asks Questions (?)
              </label>
              <label class="checkbox-label">
                <input type="checkbox" id="editEllipsis"> Uses Trailing Ellipsis (...)
              </label>
              <label class="checkbox-label">
                <input type="checkbox" id="editTildes"> Uses Tildes (~)
              </label>
            </div>
          </div>

          <!-- Slang & Vocabulary -->
          <div class="form-group">
            <label class="form-label">Characteristic Slang (comma-separated)</label>
            <input type="text" class="form-input" id="editFavoriteSlang" placeholder="lmao, fr, rip, idk, bet">
          </div>

          <div class="form-group">
            <label class="form-label">Distinctive Vocabulary & Key Topics (comma-separated)</label>
            <input type="text" class="form-input" id="editDistinctiveVocab" placeholder="server, code, gaming, irc">
          </div>

          <div class="form-group">
            <label class="form-label">Catchphrases & Recurring Expressions (comma-separated)</label>
            <input type="text" class="form-input" id="editCatchphrases" placeholder="no shot, skill issue, lets go">
          </div>

          <div class="form-group">
            <label class="form-label">Opinions & Known Stances (one per line)</label>
            <textarea class="form-textarea" id="editOpinions" placeholder="i think irc is peak&#10;i hate waking up early"></textarea>
          </div>

          <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 1rem;">
            <div class="form-group">
              <label class="form-label">Favorite Emojis (space/comma separated)</label>
              <input type="text" class="form-input" id="editFavoriteEmojis" placeholder="😁 🗣️ 🍪">
            </div>
            <div class="form-group">
              <label class="form-label">Favorite Emoticons (space/comma separated)</label>
              <input type="text" class="form-input" id="editFavoriteEmoticons" placeholder=":) :D :/ <3">
            </div>
          </div>

          <div class="form-group">
            <label class="form-label">Representative Example Messages (one per line)</label>
            <textarea class="form-textarea" style="min-height: 120px;" id="editExampleMessages" placeholder="Example verbatim message 1&#10;Example verbatim message 2"></textarea>
          </div>
        </div>
        <div class="modal-footer">
          <button type="button" class="btn btn-secondary" onclick="closeEditModal()">Cancel</button>
          <button type="submit" class="btn btn-primary">Save Changes</button>
        </div>
      </form>
    </div>
  </div>

  <!-- Messages Inspector Modal -->
  <div class="modal-overlay" id="messagesModalOverlay">
    <div class="modal">
      <div class="modal-header">
        <h2 id="messagesModalTitle">Cached Messages</h2>
        <button class="close-btn" onclick="closeMessagesModal()">&times;</button>
      </div>
      <div class="modal-body">
        <div style="display: flex; gap: 0.5rem; margin-bottom: 0.5rem;">
          <input type="text" class="form-input" id="newMessageInput" placeholder="Add custom message to this chatter's voice memory...">
          <button class="btn btn-primary" onclick="handleAddMessage()">Add</button>
        </div>

        <div class="message-list" id="modalMessageList">
          <!-- Injected by JavaScript -->
        </div>
      </div>
      <div class="modal-footer" style="justify-content: space-between;">
        <button class="btn btn-accent" onclick="regenerateFromMessagesModal()">⚡ Regenerate Profile Now</button>
        <button class="btn btn-secondary" onclick="closeMessagesModal()">Close</button>
      </div>
    </div>
  </div>

  <!-- Add New Profile Modal -->
  <div class="modal-overlay" id="newProfileModalOverlay">
    <div class="modal" style="max-width: 500px;">
      <div class="modal-header">
        <h2>Add New Chatter Profile</h2>
        <button class="close-btn" onclick="closeNewProfileModal()">&times;</button>
      </div>
      <form onsubmit="handleNewProfileSubmit(event)">
        <div class="modal-body">
          <div class="form-group">
            <label class="form-label">Discord User ID</label>
            <input type="text" class="form-input" id="newUserId" placeholder="e.g. 534859465648898071" required>
          </div>
          <div class="form-group">
            <label class="form-label">Username</label>
            <input type="text" class="form-input" id="newUsername" placeholder="e.g. chatter123" required>
          </div>
          <div class="form-group">
            <label class="checkbox-label" style="margin-top: 0.5rem;">
              <input type="checkbox" id="newIsBot"> Is Bot / AI Persona
            </label>
          </div>
        </div>
        <div class="modal-footer">
          <button type="button" class="btn btn-secondary" onclick="closeNewProfileModal()">Cancel</button>
          <button type="submit" class="btn btn-primary">Create Profile</button>
        </div>
      </form>
    </div>
  </div>

  <!-- Toast Container -->
  <div class="toast-container" id="toastContainer"></div>

  <script>
    let allProfiles = [];
    let currentFilter = 'all';
    let activeInspectingUserId = null;

    let activityEvents;
    let activityPaused = false;
    let latestActivity = [];
    let previousActivityRender = '';

    function renderActivity() {
      if (activityPaused) return;
      const serialized = JSON.stringify(latestActivity.map(item => ({ ...item, stale: ['context', 'generating', 'drafted', 'sending'].includes(item.stage) && Date.now() - item.updatedAt > 300000 })));
      if (serialized === previousActivityRender) return;
      previousActivityRender = serialized;
      const feed = document.getElementById('activityFeed');
      const scrollPosition = feed.scrollTop;
      const labels = { context: 'Loading context', generating: 'Generating', drafted: 'Draft ready', sending: 'Sending', sent: 'Sent', skipped: 'Skipped', failed: 'Failed' };
      feed.innerHTML = latestActivity.slice().reverse().map(item => {
        const age = Date.now() - item.updatedAt;
        const unfinished = ['context', 'generating', 'drafted', 'sending'].includes(item.stage);
        const stage = unfinished && age > 300000 ? 'No recent update' : labels[item.stage] || item.stage;
        return '<article class="activity-entry">' +
          '<div><strong>' + escapeHtml(item.persona) + '</strong> <span class="activity-meta">in #' + escapeHtml(item.channel) + ' · ' + escapeHtml(stage) + '</span></div>' +
          '<p>' + escapeHtml(item.summary) + '</p>' +
          '<div class="activity-meta">' + escapeHtml(new Date(item.updatedAt).toLocaleTimeString()) +
          (item.contextMessages !== undefined ? ' · ' + Number(item.contextMessages) + ' context messages' : '') +
          (item.delivery ? ' · ' + escapeHtml(item.delivery) : '') +
          (item.sentMessages !== undefined ? ' · ' + Number(item.sentMessages) + ' sent' : '') + '</div>' +
          (item.goal ? '<p><strong>Goal:</strong> ' + escapeHtml(item.goal) + '</p>' : '') +
          (item.decisionSummaryStatus ? '<div class="activity-meta">Decision summary · dashboard only</div><div class="activity-draft">' +
            (item.decisionSummaryStatus === 'ready' ? escapeHtml(item.decisionSummary || '') : item.decisionSummaryStatus === 'pending' ? 'Preparing a brief summary…' : 'Summary unavailable; reply delivery is unaffected.') + '</div>' : '') +
          (item.draft ? '<div class="activity-meta">Drafted reply</div><div class="activity-draft">' + escapeHtml(item.draft) + '</div>' : '') +
          '</article>';
      }).join('') || '<p class="activity-meta">Waiting for bot activity…</p>';
      feed.scrollTop = scrollPosition;
    }
    function toggleActivityPause() {
      activityPaused = !activityPaused;
      const button = document.getElementById('pauseActivity');
      button.textContent = activityPaused ? 'Resume preview' : 'Pause preview';
      button.setAttribute('aria-pressed', String(activityPaused));
      if (!activityPaused) renderActivity();
    }
    function connectActivityPreview() {
      activityEvents = new EventSource('api/activity/stream');
      activityEvents.onopen = () => { document.getElementById('activityConnection').textContent = 'Feed connected'; };
      activityEvents.onerror = () => { document.getElementById('activityConnection').textContent = 'Reconnecting…'; };
      activityEvents.addEventListener('activity', event => {
        try { latestActivity = JSON.parse(event.data); renderActivity(); }
        catch { document.getElementById('activityConnection').textContent = 'Invalid activity update'; }
      });
    }
    const activityAgeTimer = setInterval(renderActivity, 30000);
    window.addEventListener('beforeunload', () => { clearInterval(activityAgeTimer); if (activityEvents) activityEvents.close(); });

    async function settingsRequest(url, method = 'GET', body) {
      const res = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Settings request failed');
      return data;
    }
    async function loadGlobalGoal() {
      try {
        const goal = await settingsRequest('api/goal');
        document.getElementById('globalGoal').value = goal.text;
        document.getElementById('globalGoalEnabled').checked = goal.enabled;
        document.getElementById('goalStatus').textContent = goal.enabled ? 'Active' : 'Off';
      } catch (err) { showToast(err.message, 'error'); }
    }
    async function saveGlobalGoal(event) {
      event.preventDefault();
      const button = document.getElementById('saveGoalButton');
      button.disabled = true;
      try {
        const goal = await settingsRequest('api/goal', 'PUT', { text: document.getElementById('globalGoal').value, enabled: document.getElementById('globalGoalEnabled').checked });
        document.getElementById('goalStatus').textContent = goal.enabled ? 'Active' : 'Off';
        showToast('Global goal saved', 'success');
      } catch (err) { showToast(err.message, 'error'); }
      finally { button.disabled = false; }
    }
    async function loadBotTokenStatus(userId) {
      try {
        const data = await settingsRequest('api/profiles/' + userId + '/bot-token');
        if (document.getElementById('editUserId').value === userId) document.getElementById('botTokenStatus').textContent = data.configured ? 'Token configured: sends as this bot’s real user ID' : 'No token: uses webhook delivery';
      } catch (err) { showToast(err.message, 'error'); }
    }
    async function saveBotToken() {
      const userId = document.getElementById('editUserId').value;
      const input = document.getElementById('editBotToken');
      const token = input.value;
      input.value = '';
      try {
        await settingsRequest('api/profiles/' + userId + '/bot-token', 'PUT', { token });
        const profile = allProfiles.find(p => p.userId === userId);
        if (profile) profile.isBot = true;
        if (document.getElementById('editUserId').value === userId) document.getElementById('editIsBot').checked = true;
        renderProfiles();
        await loadBotTokenStatus(userId);
        showToast('Bot token validated and saved', 'success');
      } catch (err) { showToast(err.message, 'error'); }
    }
    async function removeBotToken() {
      const userId = document.getElementById('editUserId').value;
      try {
        await settingsRequest('api/profiles/' + userId + '/bot-token', 'DELETE');
        await loadBotTokenStatus(userId);
        showToast('Bot token removed', 'success');
      } catch (err) { showToast(err.message, 'error'); }
    }

    async function loadData() {
      try {
        const res = await fetch('api/profiles');
        const data = await res.json();
        allProfiles = data.profiles || [];
        updateStats(data.stats);
        renderProfiles();
      } catch (err) {
        showToast('Failed to load profiles: ' + err.message, 'error');
      }
    }

    function updateStats(stats) {
      if (!stats) return;
      document.getElementById('statTotalProfiles').textContent = stats.profileCount;
      document.getElementById('statTotalMessages').textContent = stats.messageCount;
      document.getElementById('statHumans').textContent = stats.humanCount;
      document.getElementById('statBots').textContent = stats.botCount;
    }

    function setFilter(filter) {
      currentFilter = filter;
      document.getElementById('filterAll').classList.toggle('active', filter === 'all');
      document.getElementById('filterHumans').classList.toggle('active', filter === 'humans');
      document.getElementById('filterBots').classList.toggle('active', filter === 'bots');
      renderProfiles();
    }

    function handleSearch() {
      renderProfiles();
    }

    function renderProfiles() {
      const query = document.getElementById('searchInput').value.trim().toLowerCase();
      const sort = document.getElementById('sortSelect').value;

      let filtered = allProfiles.filter(p => {
        if (currentFilter === 'humans' && p.isBot) return false;
        if (currentFilter === 'bots' && !p.isBot) return false;
        if (query) {
          const matchName = (p.username || '').toLowerCase().includes(query);
          const matchId = (p.userId || '').toLowerCase().includes(query);
          const matchTone = (p.tone || '').toLowerCase().includes(query);
          return matchName || matchId || matchTone;
        }
        return true;
      });

      // Sort
      if (sort === 'recent') {
        filtered.sort((a, b) => (b.lastUpdated || 0) - (a.lastUpdated || 0));
      } else if (sort === 'messages') {
        filtered.sort((a, b) => (b.messageCountAtLastBuild || 0) - (a.messageCountAtLastBuild || 0));
      } else if (sort === 'name') {
        filtered.sort((a, b) => (a.username || '').localeCompare(b.username || ''));
      } else if (sort === 'words') {
        filtered.sort((a, b) => (b.avgWords || 0) - (a.avgWords || 0));
      }

      const grid = document.getElementById('profilesGrid');
      if (filtered.length === 0) {
        grid.innerHTML = '<div class="empty-state">No matching chatter profiles found.</div>';
        return;
      }

      grid.innerHTML = filtered.map(p => {
        const initials = (p.username || '?').substring(0, 2).toUpperCase();
        const dateStr = p.lastUpdated ? new Date(p.lastUpdated).toLocaleDateString() : 'Never';

        // Trait badges
        const traitPills = [
          p.sampleConfidence ? ('<span class="trait-badge active">' + escapeHtml(p.sampleConfidence) + ' conf</span>') : null,
          p.allLowercase ? '<span class="trait-badge active">lowercase</span>' : '<span class="trait-badge">capitalized</span>',
          p.omitsApostrophes ? '<span class="trait-badge active">omits apos</span>' : null,
          p.punctuationStyle?.usesTrailingPeriods ? '<span class="trait-badge active">uses periods</span>' : '<span class="trait-badge">no periods</span>',
          p.usesShorthand ? '<span class="trait-badge active">shorthand</span>' : null,
          p.usesCapsEmphasis ? '<span class="trait-badge active">CAPS emphasis</span>' : null,
          p.burstStyle?.sendsMultiLine ? '<span class="trait-badge active">burst lines</span>' : null,
          p.formattingStyle?.usesStrikethrough ? '<span class="trait-badge active">strikethrough</span>' : null,
          p.formattingStyle?.usesMarkdownCode ? '<span class="trait-badge active">code ticks</span>' : null,
        ].filter(Boolean).join('');

        // Slang tags
        const slangTags = (p.favoriteSlang || []).slice(0, 5).map(s => \`<span class="tag-chip tag-slang">\${escapeHtml(s)}</span>\`).join('');

        // Vocab tags
        const vocabTags = (p.distinctiveVocab || []).slice(0, 6).map(v => \`<span class="tag-chip tag-vocab">\${escapeHtml(v)}</span>\`).join('');

        // Catchphrases tags
        const phraseTags = (p.catchphrases || []).slice(0, 3).map(ph => \`<span class="tag-chip">\${escapeHtml(ph)}</span>\`).join('');

        // Emojis row
        const emojisList = [
          ...(p.favoriteEmojis || []),
          ...(p.favoriteEmoticons || []),
          ...(p.customEmojis || [])
        ];
        const emojiRow = emojisList.map(e => \`<span class="tag-emoji">\${escapeHtml(e)}</span>\`).join('');

        // Examples
        const examplesHtml = (p.exampleMessages || []).slice(0, 3).map(ex => \`<div class="example-line">\${escapeHtml(ex)}</div>\`).join('');

        return \`
          <div class="card" id="card-\${p.userId}">
            <div class="card-header">
              <div class="user-info">
                <div class="avatar-bubble">\${p.isBot ? '🤖' : initials}</div>
                <div class="user-names">
                  <h3>
                    \${escapeHtml(p.username)}
                    \${p.isBot ? '<span class="badge-bot">BOT</span>' : ''}
                  </h3>
                  <div class="user-id">\${escapeHtml(p.userId)}</div>
                </div>
              </div>
              <button class="btn btn-accent btn-sm" onclick="regenerateSingleProfile('\${p.userId}')" title="Scans server text channels for messages and regenerates profile">
                🌐 Scan &amp; Regenerate
              </button>
            </div>

            <div class="badge-row">
              <span class="badge badge-length">\${p.typicalLength || 'medium'}</span>
              <span class="badge badge-tone">\${escapeHtml(p.tone || 'conversational')}</span>
              <span class="badge" style="background: rgba(255,255,255,0.05); color: #cbd5e1;">avg \${p.avgWords || 8} words</span>
            </div>

            <div class="badge-row">
              \${traitPills}
            </div>

            \${slangTags ? \`
              <div class="section-block">
                <div class="section-title">Favorite Slang</div>
                <div class="tags-container">\${slangTags}</div>
              </div>
            \` : ''}

            \${vocabTags ? \`
              <div class="section-block">
                <div class="section-title">Distinctive Vocabulary</div>
                <div class="tags-container">\${vocabTags}</div>
              </div>
            \` : ''}

            \${phraseTags ? \`
              <div class="section-block">
                <div class="section-title">Catchphrases</div>
                <div class="tags-container">\${phraseTags}</div>
              </div>
            \` : ''}

            \${emojiRow ? \`
              <div class="section-block">
                <div class="section-title">Signature Emojis & Emoticons</div>
                <div class="tags-container">\${emojiRow}</div>
              </div>
            \` : ''}

            \${examplesHtml ? \`
              <div class="section-block">
                <div class="section-title">Example Messages</div>
                <div class="examples-box">\${examplesHtml}</div>
              </div>
            \` : ''}

            <div class="card-footer">
              <div class="footer-meta">
                Updated: \${dateStr} • \${p.messageCountAtLastBuild || 0} msgs
              </div>
              <div class="card-actions">
                <button class="btn btn-secondary btn-sm" onclick="inspectMessages('\${p.userId}')">
                  💬 Msgs
                </button>
                <button class="btn btn-secondary btn-sm" onclick="openEditModal('\${p.userId}')">
                  ✏️ Edit
                </button>
                <button class="btn btn-danger btn-sm" onclick="deleteProfile('\${p.userId}')">
                  🗑️
                </button>
              </div>
            </div>
          </div>
        \`;
      }).join('');
    }

    // --- Regenerate Actions ---
    async function regenerateSingleProfile(userId) {
      showToast('Scanning server text channels for messages...', 'info');
      try {
        const res = await fetch(\`api/profiles/\${userId}/regenerate\`, { method: 'POST' });
        const data = await res.json();
        if (data.success && data.profile) {
          const idx = allProfiles.findIndex(p => p.userId === userId);
          if (idx !== -1) allProfiles[idx] = data.profile;
          renderProfiles();
          const harvestMsg = data.serverMessagesHarvested > 0
            ? \` (\${data.serverMessagesHarvested} server messages gathered)\`
            : '';
          showToast(\`Profile for \${data.profile.username} regenerated\${harvestMsg}!\`, 'success');
        } else {
          showToast('Failed to regenerate: ' + (data.error || 'Unknown error'), 'error');
        }
      } catch (err) {
        showToast('Error regenerating profile: ' + err.message, 'error');
      }
    }

    async function regenerateAllProfiles() {
      if (!confirm('This will scan all accessible server channels to harvest messages and rebuild all chatter profiles. Continue?')) return;
      showToast('Scanning server channels and regenerating all profiles...', 'info');
      try {
        const res = await fetch('api/profiles/regenerate-all', { method: 'POST' });
        const data = await res.json();
        if (data.success) {
          const harvestMsg = data.serverMessagesHarvested > 0
            ? \` with \${data.serverMessagesHarvested} server messages gathered\`
            : '';
          showToast(\`Successfully regenerated \${data.regenerated} of \${data.total} profiles\${harvestMsg}!\`, 'success');
          loadData();
        } else {
          showToast('Failed to regenerate all: ' + (data.error || 'Unknown error'), 'error');
        }
      } catch (err) {
        showToast('Error: ' + err.message, 'error');
      }
    }

    // --- Edit Modal ---
    function openEditModal(userId) {
      const p = allProfiles.find(x => x.userId === userId);
      if (!p) return;

      document.getElementById('editUserId').value = p.userId;
      document.getElementById('editModalTitle').textContent = \`Edit Profile: \${p.username}\`;
      document.getElementById('editUsername').value = p.username || '';
      document.getElementById('editTypicalLength').value = p.typicalLength || 'short (5–12 words)';
      document.getElementById('editTone').value = p.tone || '';
      document.getElementById('editAvgWords').value = p.avgWords || 8;
      document.getElementById('editMaxObservedWords').value = p.maxObservedWords || 8;
      document.getElementById('editCustomInstructions').value = p.customInstructions || '';
      document.getElementById('editLaughterStyle').value = (p.laughterStyle || []).join('\\n');
      document.getElementById('editCustomEmojis').value = (p.customEmojis || []).join('\\n');
      document.getElementById('editUsesEmoji').checked = Boolean(p.usesEmoji);
      document.getElementById('editMarkdownCode').checked = Boolean(p.formattingStyle?.usesMarkdownCode);
      document.getElementById('editStrikethrough').checked = Boolean(p.formattingStyle?.usesStrikethrough);
      document.getElementById('editBoldOrItalics').checked = Boolean(p.formattingStyle?.usesBoldOrItalics);
      document.getElementById('editSpoilers').checked = Boolean(p.formattingStyle?.usesSpoilers);
      document.getElementById('editKeysmash').checked = Boolean(p.formattingStyle?.usesKeysmash);
      document.getElementById('editSendsMultiLine').checked = Boolean(p.burstStyle?.sendsMultiLine);
      document.getElementById('editAvgLines').value = p.burstStyle?.avgLinesPerMessage || 1;


      document.getElementById('editAllLowercase').checked = Boolean(p.allLowercase);
      document.getElementById('editCapitalisesFirst').checked = Boolean(p.capitalisesFirst);
      document.getElementById('editOmitsApostrophes').checked = Boolean(p.omitsApostrophes);
      document.getElementById('editUsesShorthand').checked = Boolean(p.usesShorthand);
      document.getElementById('editUsesCapsEmphasis').checked = Boolean(p.usesCapsEmphasis);
      document.getElementById('editIsBot').checked = Boolean(p.isBot);
      document.getElementById('editBotToken').value = '';
      document.getElementById('botTokenStatus').textContent = '';
      loadBotTokenStatus(userId);

      document.getElementById('editTrailingPeriods').checked = Boolean(p.punctuationStyle?.usesTrailingPeriods);
      document.getElementById('editExclamation').checked = Boolean(p.punctuationStyle?.usesExclamation);
      document.getElementById('editQuestionMarks').checked = Boolean(p.punctuationStyle?.usesQuestionMarks);
      document.getElementById('editEllipsis').checked = Boolean(p.punctuationStyle?.usesEllipsis);
      document.getElementById('editTildes').checked = Boolean(p.punctuationStyle?.usesTildes);

      document.getElementById('editFavoriteSlang').value = (p.favoriteSlang || []).join(', ');
      document.getElementById('editDistinctiveVocab').value = (p.distinctiveVocab || []).join(', ');
      document.getElementById('editCatchphrases').value = (p.catchphrases || []).join(', ');
      document.getElementById('editOpinions').value = (p.opinions || []).join('\\n');
      document.getElementById('editFavoriteEmojis').value = (p.favoriteEmojis || []).join(' ');
      document.getElementById('editFavoriteEmoticons').value = (p.favoriteEmoticons || []).join(' ');
      document.getElementById('editExampleMessages').value = (p.exampleMessages || []).join('\\n');

      document.getElementById('editModalOverlay').classList.add('open');
    }

    async function resetCustomizations() {
      if (!confirm('Reset all manual edits and rebuild from cached messages?')) return;
      const userId = document.getElementById('editUserId').value;
      try {
        const res = await fetch('api/profiles/' + userId + '/reset-customizations', { method: 'POST' });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Reset failed');
        allProfiles = allProfiles.map(p => p.userId === userId ? data.profile : p);
        renderProfiles();
        openEditModal(userId);
        showToast('Customizations reset', 'success');
      } catch (err) { showToast(err.message, 'error'); }
    }

    function closeEditModal() {
      document.getElementById('editBotToken').value = '';
      document.getElementById('editModalOverlay').classList.remove('open');
    }

    async function handleEditSubmit(e) {
      e.preventDefault();
      const userId = document.getElementById('editUserId').value;
      const updates = {
        avgWords: Number(document.getElementById('editAvgWords').value),
        maxObservedWords: Number(document.getElementById('editMaxObservedWords').value),
        customInstructions: document.getElementById('editCustomInstructions').value.trim(),
        laughterStyle: document.getElementById('editLaughterStyle').value.split('\\n').map(s => s.trim()).filter(Boolean),
        customEmojis: document.getElementById('editCustomEmojis').value.split('\\n').map(s => s.trim()).filter(Boolean),
        usesEmoji: document.getElementById('editUsesEmoji').checked,
        burstStyle: { sendsMultiLine: document.getElementById('editSendsMultiLine').checked, avgLinesPerMessage: Number(document.getElementById('editAvgLines').value) },
        formattingStyle: {
          usesMarkdownCode: document.getElementById('editMarkdownCode').checked,
          usesStrikethrough: document.getElementById('editStrikethrough').checked,
          usesBoldOrItalics: document.getElementById('editBoldOrItalics').checked,
          usesSpoilers: document.getElementById('editSpoilers').checked,
          usesKeysmash: document.getElementById('editKeysmash').checked,
        },

        username: document.getElementById('editUsername').value.trim(),
        typicalLength: document.getElementById('editTypicalLength').value,
        tone: document.getElementById('editTone').value.trim(),
        allLowercase: document.getElementById('editAllLowercase').checked,
        capitalisesFirst: document.getElementById('editCapitalisesFirst').checked,
        omitsApostrophes: document.getElementById('editOmitsApostrophes').checked,
        usesShorthand: document.getElementById('editUsesShorthand').checked,
        usesCapsEmphasis: document.getElementById('editUsesCapsEmphasis').checked,
        isBot: document.getElementById('editIsBot').checked,
        punctuationStyle: {
          usesTrailingPeriods: document.getElementById('editTrailingPeriods').checked,
          usesExclamation: document.getElementById('editExclamation').checked,
          usesQuestionMarks: document.getElementById('editQuestionMarks').checked,
          usesEllipsis: document.getElementById('editEllipsis').checked,
          usesTildes: document.getElementById('editTildes').checked,
        },
        usesPunctuation: document.getElementById('editTrailingPeriods').checked,
        favoriteSlang: document.getElementById('editFavoriteSlang').value.split(',').map(s => s.trim()).filter(Boolean),
        distinctiveVocab: document.getElementById('editDistinctiveVocab').value.split(',').map(s => s.trim()).filter(Boolean),
        catchphrases: document.getElementById('editCatchphrases').value.split(',').map(s => s.trim()).filter(Boolean),
        opinions: document.getElementById('editOpinions').value.split('\\n').map(s => s.trim()).filter(Boolean),
        favoriteEmojis: document.getElementById('editFavoriteEmojis').value.split(/[ ,]+/).map(s => s.trim()).filter(Boolean),
        favoriteEmoticons: document.getElementById('editFavoriteEmoticons').value.split(/[ ,]+/).map(s => s.trim()).filter(Boolean),
        exampleMessages: document.getElementById('editExampleMessages').value.split('\\n').map(s => s.trim()).filter(Boolean),
      };

      try {
        const res = await fetch(\`api/profiles/\${userId}\`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(updates),
        });
        const data = await res.json();
        if (data.success && data.profile) {
          const idx = allProfiles.findIndex(p => p.userId === userId);
          if (idx !== -1) allProfiles[idx] = data.profile;
          renderProfiles();
          closeEditModal();
          showToast('Profile updated successfully!', 'success');
        } else {
          showToast('Failed to update: ' + (data.error || 'Unknown error'), 'error');
        }
      } catch (err) {
        showToast('Error: ' + err.message, 'error');
      }
    }

    // --- Messages Inspector Modal ---
    async function inspectMessages(userId) {
      activeInspectingUserId = userId;
      const p = allProfiles.find(x => x.userId === userId);
      document.getElementById('messagesModalTitle').textContent = \`Cached Messages for \${p?.username || userId}\`;
      document.getElementById('modalMessageList').innerHTML = '<div>Loading messages...</div>';
      document.getElementById('messagesModalOverlay').classList.add('open');

      try {
        const res = await fetch(\`api/profiles/\${userId}/messages\`);
        const data = await res.json();
        renderMessageList(data.messages || []);
      } catch (err) {
        document.getElementById('modalMessageList').innerHTML = '<div style=\"color: #f87171;\">Failed to load messages</div>';
      }
    }

    function renderMessageList(messages) {
      const container = document.getElementById('modalMessageList');
      if (messages.length === 0) {
        container.innerHTML = '<div style=\"color: var(--text-dim); padding: 1rem;\">No messages cached for this chatter yet.</div>';
        return;
      }

      container.innerHTML = messages.map((m, idx) => \`
        <div class="message-item">
          <span style="color: var(--text-dim); font-family: 'JetBrains Mono'; font-size: 0.75rem; margin-right: 0.5rem;">#\${idx + 1}</span>
          <div class="message-text">\${escapeHtml(m)}</div>
          <button class="btn btn-danger btn-sm" onclick="deleteMessageIndex(\${idx})">✕</button>
        </div>
      \`).join('');
    }

    async function handleAddMessage() {
      const input = document.getElementById('newMessageInput');
      const text = input.value.trim();
      if (!text || !activeInspectingUserId) return;

      try {
        const res = await fetch(\`api/profiles/\${activeInspectingUserId}/messages\`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ message: text }),
        });
        const data = await res.json();
        if (data.success) {
          input.value = '';
          renderMessageList(data.messages || []);
          showToast('Message added to cache', 'success');
        }
      } catch (err) {
        showToast('Failed to add message', 'error');
      }
    }

    async function deleteMessageIndex(idx) {
      if (!activeInspectingUserId) return;
      try {
        const res = await fetch(\`api/profiles/\${activeInspectingUserId}/messages/\${idx}\`, {
          method: 'DELETE',
        });
        const data = await res.json();
        if (data.success) {
          renderMessageList(data.messages || []);
          showToast('Message deleted from cache', 'success');
        }
      } catch (err) {
        showToast('Failed to delete message', 'error');
      }
    }

    async function regenerateFromMessagesModal() {
      if (!activeInspectingUserId) return;
      await regenerateSingleProfile(activeInspectingUserId);
      closeMessagesModal();
    }

    function closeMessagesModal() {
      document.getElementById('messagesModalOverlay').classList.remove('open');
      activeInspectingUserId = null;
    }

    // --- Delete Profile ---
    async function deleteProfile(userId) {
      const p = allProfiles.find(x => x.userId === userId);
      if (!confirm(\`Are you sure you want to delete profile for "\${p?.username || userId}"?\`)) return;

      try {
        const res = await fetch(\`api/profiles/\${userId}\`, { method: 'DELETE' });
        const data = await res.json();
        if (data.success) {
          allProfiles = allProfiles.filter(x => x.userId !== userId);
          renderProfiles();
          showToast('Profile deleted', 'success');
        }
      } catch (err) {
        showToast('Failed to delete: ' + err.message, 'error');
      }
    }

    // --- Add New Profile ---
    function openNewProfileModal() {
      document.getElementById('newUserId').value = '';
      document.getElementById('newUsername').value = '';
      document.getElementById('newIsBot').checked = false;
      document.getElementById('newProfileModalOverlay').classList.add('open');
    }

    function closeNewProfileModal() {
      document.getElementById('newProfileModalOverlay').classList.remove('open');
    }

    async function handleNewProfileSubmit(e) {
      e.preventDefault();
      const userId = document.getElementById('newUserId').value.trim();
      const username = document.getElementById('newUsername').value.trim();
      const isBot = document.getElementById('newIsBot').checked;

      try {
        const res = await fetch('api/profiles/create', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ userId, username, isBot }),
        });
        const data = await res.json();
        if (data.success && data.profile) {
          allProfiles.unshift(data.profile);
          renderProfiles();
          closeNewProfileModal();
          showToast(\`Profile for \${username} created!\`, 'success');
        } else {
          showToast('Error: ' + (data.error || 'Failed to create'), 'error');
        }
      } catch (err) {
        showToast('Error: ' + err.message, 'error');
      }
    }

    // --- Export ---
    function exportProfiles() {
      window.location.href = 'api/export';
    }

    // --- Toast UI Helper ---
    function showToast(message, type = 'info') {
      const container = document.getElementById('toastContainer');
      const toast = document.createElement('div');
      toast.className = \`toast \${type}\`;
      toast.textContent = message;
      container.appendChild(toast);
      setTimeout(() => {
        toast.style.opacity = '0';
        toast.style.transition = 'opacity 0.3s ease';
        setTimeout(() => toast.remove(), 300);
      }, 3500);
    }

    function escapeHtml(str) {
      if (typeof str !== 'string') return '';
      return str
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
    }

    // Initial load
    loadData();
    loadGlobalGoal();
    connectActivityPreview();
  </script>
</body>
</html>`;
  }
}

// Standalone execution support: node dist/web-server.js
if (require.main === module && 'enableLegacyImpersonation' in config && config.enableLegacyImpersonation === true) {
  const logger = new Logger(process.cwd());
  const dataDir = join(process.cwd(), 'data');
  const profiles = new Map<string, ProfileManager>();
  const listServers = () => existsSync(dataDir)
    ? readdirSync(dataDir, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && /^\d+$/.test(entry.name) &&
        new BotControls(join(dataDir, entry.name)).profilesEnabled())
      .map(entry => ({ id: entry.name, name: entry.name }))
    : [];
  const port = parseInt(process.env.WEB_PORT || '3847', 10);
  const server = new WebServer(logger, listServers, id => {
    if (!listServers().some(server => server.id === id)) return undefined;
    const existing = profiles.get(id);
    if (existing) return { profileManager: existing };
    const profileManager = new ProfileManager(logger, join(dataDir, id));
    profiles.set(id, profileManager);
    return { profileManager };
  }, port);
  server.start().catch(err => {
    logger.error('Failed to start standalone web GUI:', err);
    process.exit(1);
  });
}

if (require.main === module && !('enableLegacyImpersonation' in config && config.enableLegacyImpersonation === true)) {
  console.log('The profile dashboard requires enableLegacyImpersonation in src/config.json.');
}
