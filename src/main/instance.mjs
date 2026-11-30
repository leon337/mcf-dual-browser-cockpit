import path from 'node:path';
import { mkdirSync, writeFileSync, renameSync, chmodSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

export function instanceConfig(argv, base) {
  const flags = argv.filter(value => value.startsWith('--instance='));
  const profileFlags = argv.filter(value => value.startsWith('--agent-profile='));
  const userDataRootFlags = argv.filter(value => value.startsWith('--user-data-root='));
  const id = flags.length ? flags[0].slice(11) : 'principal';
  const agentProfile = profileFlags.length ? profileFlags[0].slice(16) : 'audit-architecture';
  if (flags.length > 1 || !/^[a-z0-9][a-z0-9-]{0,47}$/.test(id)) throw new Error('invalid_instance_id');
  if (profileFlags.length > 1 || !/^[a-z0-9][a-z0-9-]{0,47}$/.test(agentProfile)) throw new Error('invalid_agent_profile');
  if (userDataRootFlags.length > 1) throw new Error('invalid_user_data_root');
  const userDataRoot = userDataRootFlags.length ? userDataRootFlags[0].slice(17) : base;
  if (typeof userDataRoot !== 'string' || !userDataRoot.trim() || !path.isAbsolute(userDataRoot)) {
    throw new Error('invalid_user_data_root');
  }
  const userData = path.join(userDataRoot, 'instances', id);
  const isolatedSessionData = argv.includes('--isolated-session-data');
  const sessionData = isolatedSessionData
    ? path.join(userData, 'session-data')
    : path.dirname(path.dirname(userData));
  return { id, agentProfile, userData, sessionData, isolatedSessionData };
}

export function atomicJson(file, data) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(data, null, 2), { mode: 0o600, flag: 'wx' });
  renameSync(temp, file);
  chmodSync(file, 0o600);
}