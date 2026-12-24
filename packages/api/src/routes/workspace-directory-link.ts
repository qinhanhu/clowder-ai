import { execFile } from 'node:child_process';
import { isAbsolute, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { normalizeWindowsDriveLinkPath } from '../domains/workspace/workspace-path-resolution.js';
import { assertWorkspacePathAllowed } from '../domains/workspace/workspace-security.js';
import { isDirectLoopbackRequest, isTrustedLocalApiRequest } from '../utils/loopback-request.js';
import { validateProjectPath } from '../utils/project-path.js';

async function openFinder(path: string) {
  if (process.platform !== 'darwin') throw new Error('Finder unavailable');
  await promisify(execFile)('/usr/bin/open', ['-a', 'Finder', '--', path], { timeout: 5000 });
}

const linkBody = z.object({ path: z.string().min(1).max(4096), finder: z.boolean() }).strict();

async function allowedDirectory(input: string) {
  const path = resolve(normalizeWindowsDriveLinkPath(input));
  const directory = await validateProjectPath(path);
  // Never follow an untrusted link through a symlink to a different location.
  if (!directory || directory !== path) return null;
  try {
    assertWorkspacePathAllowed(directory);
    return directory;
  } catch {
    return null;
  }
}

// Navigation only. Never register a directory, change a thread or launch a file handler.
export function registerDirectoryLinkRoute(
  app: FastifyInstance,
  user: (request: FastifyRequest) => string | null,
  open = openFinder,
) {
  app.post('/api/workspace/directory-link', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    if (!user(request)) return reply.code(401).send({ error: 'identity_required' });
    const body = linkBody.safeParse(request.body);
    if (!body.success || !isAbsolute(body.data.path) || body.data.path.includes('\0'))
      return reply.code(400).send({ error: 'invalid_path' });
    const { finder } = body.data;
    if (finder && (!isDirectLoopbackRequest(request) || !isTrustedLocalApiRequest(request)))
      return reply.code(403).send({ error: 'local_only' });
    const directory = await allowedDirectory(body.data.path);
    if (!directory) return finder ? reply.code(403).send({ error: 'directory_required' }) : { directory: false };
    if (finder) {
      try {
        await open(directory);
      } catch {
        return reply.code(503).send({ error: 'finder_unavailable' });
      }
    }
    return { directory: true };
  });
}
