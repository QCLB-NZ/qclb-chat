// Membership and roles are staged for the owner's next encrypted profile.
// Mutes apply separately to the current, already published roster.
export function groupMembers({ list, group, names, me, enabled, onMute }) {
  const owner = group?.from || me;
  const editor = me === owner;
  const controls = [];
  let live = group;
  list.replaceChildren();
  for (const name of names) {
    const member = !group ? name === me : group.members.includes(name);
    if (!editor && !member) continue;
    const row = document.createElement('div');
    row.dataset.member = name;
    const label = document.createElement('label');
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.value = name;
    box.checked = member;
    box.disabled = !editor || name === owner;
    const isAdmin = !group?.invalid && !!group?.admins?.includes(name);
    const caption = document.createElement('span');
    caption.textContent = name + (name === owner ? '（群主）' : isAdmin && !editor ? '（管理员）' : '');
    label.append(box, caption);
    const muted = document.createElement('span');
    muted.textContent = '已禁言';
    muted.className = 'muted-member';
    row.append(label, muted);

    let role, mute;
    if (enabled && editor && name !== owner) {
      role = document.createElement('button');
      role.type = 'button';
      role.className = 'admin-role';
      role.setAttribute('aria-label', name + ' 的管理员权限');
      role.setAttribute('aria-pressed', String(isAdmin));
      role.onclick = () => {
        role.setAttribute('aria-pressed', String(!selected()));
        refresh();
      };
      row.append(role);
    }
    if (enabled && group && !group.invalid && member && name !== owner && !isAdmin &&
        (editor || group.admins?.includes(me))) {
      mute = document.createElement('button');
      mute.type = 'button';
      mute.className = 'mute-action';
      mute.onclick = async () => {
        mute.disabled = true;
        try { await onMute(live, name, !live.muted?.includes(name)); }
        finally { mute.disabled = false; }
      };
      row.append(mute);
    }
    function selected() { return box.checked && role?.getAttribute('aria-pressed') === 'true'; }
    function refresh() {
      const silenced = !!live?.muted?.includes(name);
      if (role) {
        role.hidden = !box.checked;
        role.textContent = selected() ? '✓ 管理员' : '设为管理员';
      }
      if (mute) {
        mute.hidden = !box.checked || selected();
        mute.textContent = silenced ? '解禁' : '禁言';
        mute.setAttribute('aria-label', mute.textContent + ' ' + name);
      }
      muted.hidden = !silenced || !!mute;
    }
    box.onchange = refresh;
    refresh();
    list.append(row);
    controls.push({ name, box, selected, refresh });
  }
  return {
    members:() => controls.filter(c => c.box.checked).map(c => c.name).sort(),
    admins:() => controls.filter(c => c.selected()).map(c => c.name).sort(),
    sync(next) {
      live = next;
      for (const item of controls) item.refresh();
    },
  };
}
