export interface GranularPermissionState {
  is_private: boolean;
  allowed_roles: string[];
  allowed_position_ids: string[];
  allowed_user_ids: string[];
  denied_user_ids: string[];
  write_mode: 'ALL' | 'READ_ONLY' | 'CUSTOM';
  write_roles: string[];
  write_position_ids: string[];
  write_user_ids: string[];
  denied_write_user_ids: string[];
}

export const ALL_SCAN_ROLES = ['OWNER', 'ADMIN', 'MANAGER', 'UPLOADER', 'MEMBER'];
export const LEADER_SCAN_ROLES = ['OWNER', 'ADMIN', 'MANAGER'];

export function createPermissionStateFromRecord(record?: any): GranularPermissionState {
  const isPriv = Boolean(record?.is_private);
  const wMode = String(record?.write_mode || (String(record?.type || '').toUpperCase().startsWith('ANNOUNCEMENT') ? 'READ_ONLY' : 'ALL')).toUpperCase();
  const normalizedWriteMode: 'ALL' | 'READ_ONLY' | 'CUSTOM' =
    wMode === 'READ_ONLY' || wMode === 'CUSTOM' ? wMode : 'ALL';

  return {
    is_private: isPriv,
    allowed_roles:
      Array.isArray(record?.allowed_roles) && record.allowed_roles.length > 0
        ? [...record.allowed_roles]
        : isPriv
          ? [...LEADER_SCAN_ROLES]
          : [...ALL_SCAN_ROLES],
    allowed_position_ids: Array.isArray(record?.allowed_position_ids) ? [...record.allowed_position_ids] : [],
    allowed_user_ids: Array.isArray(record?.allowed_user_ids) ? [...record.allowed_user_ids] : [],
    denied_user_ids: Array.isArray(record?.denied_user_ids) ? [...record.denied_user_ids] : [],
    write_mode: normalizedWriteMode,
    write_roles:
      Array.isArray(record?.write_roles) && record.write_roles.length > 0
        ? [...record.write_roles]
        : normalizedWriteMode === 'READ_ONLY'
          ? [...LEADER_SCAN_ROLES]
          : [...ALL_SCAN_ROLES],
    write_position_ids: Array.isArray(record?.write_position_ids) ? [...record.write_position_ids] : [],
    write_user_ids: Array.isArray(record?.write_user_ids) ? [...record.write_user_ids] : [],
    denied_write_user_ids: Array.isArray(record?.denied_write_user_ids) ? [...record.denied_write_user_ids] : []
  };
}

export function appendGranularPermissionsToFormData(
  fd: FormData,
  state: GranularPermissionState,
  includeClearFlags = true
) {
  fd.set('is_private', state.is_private ? 'true' : 'false');
  const viewRoles = state.is_private
    ? (state.allowed_roles.length > 0 ? state.allowed_roles : [...LEADER_SCAN_ROLES])
    : [...ALL_SCAN_ROLES];
  for (const r of viewRoles) fd.append('allowed_roles', r);

  if (state.is_private && state.allowed_position_ids.length > 0) {
    for (const pid of state.allowed_position_ids) fd.append('allowed_position_ids', pid);
  } else if (includeClearFlags) {
    fd.set('clear_positions', '1');
  }

  if (state.is_private && state.allowed_user_ids.length > 0) {
    for (const uid of state.allowed_user_ids) fd.append('allowed_user_ids', uid);
  } else if (includeClearFlags) {
    fd.set('clear_users', '1');
  }

  if (state.denied_user_ids.length > 0) {
    for (const uid of state.denied_user_ids) fd.append('denied_user_ids', uid);
  } else if (includeClearFlags) {
    fd.set('clear_denied_users', '1');
  }

  fd.set('write_mode', state.write_mode);
  const wRoles =
    state.write_mode === 'CUSTOM'
      ? (state.write_roles.length > 0 ? state.write_roles : [...LEADER_SCAN_ROLES])
      : state.write_mode === 'READ_ONLY'
        ? [...LEADER_SCAN_ROLES]
        : [...ALL_SCAN_ROLES];
  for (const r of wRoles) fd.append('write_roles', r);

  if (state.write_mode === 'CUSTOM' && state.write_position_ids.length > 0) {
    for (const pid of state.write_position_ids) fd.append('write_position_ids', pid);
  } else if (includeClearFlags) {
    fd.set('clear_write_positions', '1');
  }

  if (state.write_user_ids.length > 0) {
    for (const uid of state.write_user_ids) fd.append('write_user_ids', uid);
  } else if (includeClearFlags) {
    fd.set('clear_write_users', '1');
  }

  if (state.denied_write_user_ids.length > 0) {
    for (const uid of state.denied_write_user_ids) fd.append('denied_write_user_ids', uid);
  } else if (includeClearFlags) {
    fd.set('clear_denied_write_users', '1');
  }
}
