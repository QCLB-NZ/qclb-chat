// Presentation helpers. This module has no account state, transport or persistence.
const svgNS = 'http://www.w3.org/2000/svg';

export function attachmentKind(type) {
  if (/^image\/(png|jpeg|gif|webp)$/.test(type)) return 'image';
  if (/^audio\/(webm|mp4|ogg|mpeg|wav)$/.test(type)) return 'voice';
  return 'file';
}

export function portrait(element, name, label, group = false) {
  element.dataset.initial = Array.from(label.trim())[0]?.toUpperCase() || '?';
  let color = 0;
  for (const char of name) color = (31 * color + char.codePointAt(0)) % 6;
  element.dataset.tint = group ? 'group' : String(color);
}

export function messageAction(label, icon, onClick) {
  const control = document.createElement('button');
  control.type = 'button';
  control.title = label;
  control.textContent = label;
  control.setAttribute('aria-label', label);
  const svg = document.createElementNS(svgNS, 'svg');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'glyph');
  svg.setAttribute('viewBox', '0 0 24 24');
  const use = document.createElementNS(svgNS, 'use');
  use.setAttribute('href', '#' + icon + '-symbol');
  svg.append(use);
  control.append(svg);
  control.onclick = onClick;
  return control;
}

const choices = [
  '😀','😁','😂','🥰','😉','😎','🤔','🥹',
  '👍','👏','🙏','🤝','🙌','👌','💪','👋',
  '❤️','🎉','🔥','✨','💡','✅','🎯','💯',
  '☀️','🌙','🌈','🌻','🍀','☕','🍰','🚀',
];

// Insert through the same input event as typing so drafts and message validation
// stay in one place. The picker never keeps a copy of the conversation text.
export function initEmojiPanel({ toggle, panel, input, warn }) {
  function close() {
    panel.hidden = true;
    toggle.setAttribute('aria-expanded', 'false');
  }
  function insert(text) {
    close();
    if (input.disabled) return;
    const { selectionStart:start, selectionEnd:end } = input;
    input.focus({ preventScroll:true });
    if (input.value.length - (end - start) + text.length > input.maxLength) {
      warn('消息已达长度上限');
      return;
    }
    input.setRangeText(text, start, end, 'end');
    input.dispatchEvent(new Event('input', { bubbles:true }));
  }
  for (const value of choices) {
    const option = document.createElement('button');
    option.type = 'button';
    option.textContent = value;
    option.onclick = () => insert(value);
    panel.append(option);
  }
  toggle.onclick = () => {
    if (!panel.hidden || input.disabled) return close();
    panel.hidden = false;
    toggle.setAttribute('aria-expanded', 'true');
    panel.firstElementChild.focus({ preventScroll:true });
  };
  document.addEventListener('pointerdown', event => {
    if (!panel.hidden && !panel.contains(event.target) && !toggle.contains(event.target)) close();
  });
  document.addEventListener('focusin', event => {
    if (!panel.hidden && !panel.contains(event.target) && event.target !== toggle) close();
  });
  document.addEventListener('keydown', event => {
    if (panel.hidden || event.key !== 'Escape') return;
    event.preventDefault();
    close();
    toggle.focus();
  });
  return close;
}
