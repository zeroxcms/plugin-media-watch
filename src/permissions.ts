// ============================================================
// Who may do what, from the `x-cms-user` header the host forwards.
//
// Mirrors the posture every other 0xCMS plugin admin uses: roles first, then
// the plugin's own namespaced permissions. Running a watch is separated from
// editing one because a run writes (and possibly publishes) a content page —
// an editor may be trusted to press it without being trusted to repoint the
// watch at a different link.
// ============================================================

export interface WatchAdminAccess {
  canView: boolean;
  canEdit: boolean;
  canRun: boolean;
  canDelete: boolean;
}

const FULL_ACCESS: WatchAdminAccess = { canView: true, canEdit: true, canRun: true, canDelete: true };
const NO_ACCESS: WatchAdminAccess = { canView: false, canEdit: false, canRun: false, canDelete: false };

export function watchAdminAccessForRequest(request: Request): WatchAdminAccess {
  const roles = cmsUserRoles(request);
  const permissions = cmsUserPermissions(request);

  // Direct secret-authenticated calls (tests, local tooling) predate
  // `x-cms-user` forwarding. Treat those as trusted full-access calls.
  if (!roles.length) return { ...FULL_ACCESS };
  if (roles.includes('admin') || roles.includes('editor')) return { ...FULL_ACCESS };

  const canWrite = permissions.includes('media-watch:write');
  const canRun = canWrite || permissions.includes('media-watch:run');
  const canView = canRun || permissions.includes('media-watch:view') || roles.includes('moderator');
  if (!canView) return { ...NO_ACCESS };

  return { canView: true, canEdit: canWrite, canRun, canDelete: canWrite };
}

/** The signed-in admin's id, for attributing page writes in the audit trail. */
export function actingUserId(request: Request): string | undefined {
  const raw = request.headers.get('x-cms-user');
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as { id?: unknown };
    return typeof parsed.id === 'string' && parsed.id ? parsed.id : undefined;
  } catch {
    return undefined;
  }
}

/** The host's signed proof of who is signed in. */
export function actingUserToken(request: Request): string | undefined {
  try {
    const user = JSON.parse(request.headers.get('x-cms-user') ?? 'null') as { acting_token?: unknown } | null;
    return typeof user?.acting_token === 'string' ? user.acting_token : undefined;
  } catch {
    return undefined;
  }
}

function cmsUserRoles(request: Request): string[] {
  const raw = request.headers.get('x-cms-user');
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as { role?: unknown };
    if (typeof parsed.role !== 'string') return [];
    return [...new Set(parsed.role.split(',').map((role) => role.trim().toLowerCase()).filter(Boolean))];
  } catch {
    return [];
  }
}

function cmsUserPermissions(request: Request): string[] {
  const raw = request.headers.get('x-cms-user');
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as { permissions?: unknown };
    const list = Array.isArray(parsed.permissions)
      ? parsed.permissions.filter((permission): permission is string => typeof permission === 'string')
      : typeof parsed.permissions === 'string' ? parsed.permissions.split(',') : [];
    return [...new Set(list.map((permission) => permission.trim().toLowerCase()).filter(Boolean))];
  } catch {
    return [];
  }
}

export function forbidden(): Response {
  return new Response('Forbidden', { status: 403 });
}
