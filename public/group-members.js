// Membership and roles are staged for the owner's next encrypted profile.
// Mutes apply separately to the current, already published roster.
export function groupMembers({ list, group, names, me, enabled, onMute, onInvite }) {
  const owner = group?.from || me;
  const editor = me === owner;
  const controls = [];
  let live = group, pending;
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

    let role, mute, invite;
    if (onInvite && !member) {
      invite = document.createElement('button');
      invite.type = 'button';
      invite.className = 'invite-action';
      invite.onclick = () => onInvite(name);
      row.append(invite);
    }
    if (enabled && editor && name !== owner) {
      role = document.createElement('button');
      role.type = 'button';
      role.className = 'admin-role';
      role.setAttribute('aria-label', name + ' 的管理员权限');
      role.setAttribute('aria-pressed', String(isAdmin));
      role.onclick = () => {
        role.setAttribute('aria-pressed', String(!selected()));
        refresh();
        role.dispatchEvent(new Event('change', { bubbles:true }));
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
      if (invite) {
        invite.hidden = box.checked;
        invite.disabled = !!pending || live.members.length >= 24;
        invite.textContent = pending?.to === name ? '已邀请' : '邀请';
      }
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
    controls.push({ name, row, box, selected, refresh });
  }
  return {
    filter(value, selectedOnly, mutedOnly, leadersOnly) {
      const query = value.trim().toLowerCase();
      let visible = 0, checked = 0, added = 0, removed = 0;
      for (const { name, row, box, selected } of controls) {
        if (box.checked) checked++;
        if (group && box.checked !== group.members.includes(name)) {
          if (box.checked) added++;
          else removed++;
        }
        const matches = (!selectedOnly || box.checked) && (!mutedOnly || live.muted?.includes(name)) &&
          (!leadersOnly || name === owner || (editor ? selected() : group.admins?.includes(name))) &&
          name.toLowerCase().includes(query);
        row.classList.toggle('hidden', !matches);
        if (matches) visible++;
      }
      return { visible, checked, added, removed };
    },
    members:() => controls.filter(c => c.box.checked).map(c => c.name).sort(),
    admins:() => controls.filter(c => c.selected()).map(c => c.name).sort(),
    invitations(item) {
      pending = item;
      for (const entry of controls) entry.refresh();
    },
    sync(next) {
      live = next;
      for (const item of controls) item.refresh();
    },
  };
}
