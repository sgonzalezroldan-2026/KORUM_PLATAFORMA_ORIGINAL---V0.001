import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { panelActorOrDeny } from '@/lib/panel/panel-action-actor';
import type { SessionActor } from '@/repositories/tenant-guard';

/**
 * N66 (Sprint 5.22a): las acciones del panel que exigen el segundo factor antes de llamar al servicio dejan el rechazo en la auditoría (`tenant.access_denied`),
 * como pide la Regla 01 §4. La barrera no cambia: sin segundo factor no se opera.
 */

function auditDb() {
  const create = vi.fn().mockResolvedValue({});
  return { db: { auditLog: { create } } as never, create };
}

const member = (secondFactor: boolean | undefined): SessionActor => ({ kind: 'user', userId: 'user-1', isSuperadmin: false, memberships: [{ organizationId: 'org-1', role: 'DIRECTOR' }], secondFactor });

describe('N66 · acciones del panel sin segundo factor', () => {
  it('con el segundo factor deja pasar a la persona y no anota nada', async () => {
    const { db, create } = auditDb();
    const actor = await panelActorOrDeny(db, member(true), 'org-1', 'panel.approvals');
    expect(actor).toMatchObject({ kind: 'user', userId: 'user-1' });
    expect(create).not.toHaveBeenCalled();
  });

  it('sin el segundo factor no deja operar y anota el acceso denegado con la operación intentada, sin datos personales', async () => {
    const { db, create } = auditDb();
    expect(await panelActorOrDeny(db, member(undefined), 'org-1', 'panel.campaign_payouts')).toBeNull();
    expect(create).toHaveBeenCalledTimes(1);
    const data = create.mock.calls[0]![0].data;
    expect(data).toMatchObject({ action: 'tenant.access_denied', organizationId: 'org-1', actorUserId: 'user-1', targetType: 'Organization', targetId: 'org-1' });
    expect(data.metadataJson).toEqual({ attempted: 'panel.campaign_payouts', reason: 'SECOND_FACTOR_REQUIRED', actor: 'user', organizations: ['org-1:DIRECTOR'] });
  });

  it('sin sesión tampoco opera y el intento queda anotado', async () => {
    const { db, create } = auditDb();
    expect(await panelActorOrDeny(db, { kind: 'anonymous' }, 'org-1', 'panel.gate_admin')).toBeNull();
    expect(create.mock.calls[0]![0].data).toMatchObject({ action: 'tenant.access_denied', actorUserId: null, metadataJson: { attempted: 'panel.gate_admin', reason: 'SECOND_FACTOR_REQUIRED', actor: 'anonymous' } });
  });

  it('ninguna acción del panel vuelve a rechazar el segundo factor por su cuenta, sin dejar rastro', () => {
    const root = path.join(process.cwd(), 'src/app/[locale]/(dashboard)/panel/[orgSlug]/(gestion)');
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/actions\.ts$/.test(entry.name)) files.push(full);
      }
    };
    walk(root);
    expect(files.length).toBeGreaterThan(5);
    const silent = files.filter((file) => /secondFactor !== true\)\s*return/.test(fs.readFileSync(file, 'utf8')));
    expect(silent.map((file) => path.relative(root, file))).toEqual([]);
  });
});
