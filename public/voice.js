// Recording is local. Only a confirmed File enters the existing encrypted attachment flow.
const $ = id => document.getElementById(id);
const formats = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus', 'audio/webm'];
const maxSeconds = 60;
const maxSize = 8 * 1024 * 1024;

export function initVoice({ attach, toast }) {
  const trigger = $('voice'), dialog = $('voice-dialog'), preview = $('voice-preview');
  const mimeType = formats.find(type => globalThis.MediaRecorder?.isTypeSupported?.(type));
  if (!mimeType || !navigator.mediaDevices?.getUserMedia) return () => {};
  trigger.hidden = false;
  let active;

  function release(session) {
    clearInterval(session.timer);
    for (const track of session.stream?.getTracks() || []) track.stop();
  }
  function cancel() {
    const session = active;
    if (!session) return;
    active = null;
    release(session);
    if (session.recorder?.state === 'recording') session.recorder.stop();
    preview.pause();
    preview.removeAttribute('src');
    preview.load();
    if (session.url) URL.revokeObjectURL(session.url);
    dialog.close();
  }
  function fail(session, message) {
    if (session !== active) return;
    cancel();
    toast(message);
  }
  function finish() {
    const session = active;
    if (session?.recorder?.state !== 'recording') return;
    $('voice-stop').disabled = true;
    session.seconds = Math.min(maxSeconds, Math.ceil((performance.now() - session.start) / 1000));
    session.recorder.stop();
    release(session);
  }
  trigger.onclick = async () => {
    if (active || trigger.disabled) return;
    const session = active = {};
    $('voice-stop').hidden = false;
    $('voice-stop').disabled = true;
    $('voice-use').hidden = preview.hidden = true;
    $('voice-status').textContent = '正在请求麦克风权限…';
    dialog.showModal();
    try {
      session.stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      // The prompt can finish after Escape, sign-out, or a conversation change.
      if (session !== active) return release(session);
      const recorder = session.recorder = new MediaRecorder(session.stream, { mimeType });
      const chunks = [];
      let size = 0;
      recorder.ondataavailable = ({ data }) => {
        if (active !== session || !data.size) return;
        size += data.size;
        if (size > maxSize) return fail(session, '录音超过 8 MiB，请缩短后重试');
        chunks.push(data);
      };
      recorder.onerror = () => fail(session, '录音中断，请重试');
      recorder.onstop = () => {
        if (active !== session) return;
        release(session);
        if (!session.seconds || !chunks.length) return fail(session, '没有录到声音，请重试');
        const type = mimeType.split(';')[0], ext = type === 'audio/mp4' ? 'm4a' : type.slice(6);
        session.file = new File(chunks, '语音 ' + session.seconds + ' 秒.' + ext, { type });
        preview.src = session.url = URL.createObjectURL(session.file);
        $('voice-status').textContent = '录制完成 · ' + session.seconds + ' 秒';
        $('voice-stop').hidden = true;
        $('voice-use').hidden = preview.hidden = false;
        $('voice-use').focus();
      };
      recorder.start(1000);
      session.start = performance.now();
      $('voice-stop').disabled = false;
      const tick = () => {
        const seconds = Math.floor((performance.now() - session.start) / 1000);
        if (seconds >= maxSeconds) return finish();
        $('voice-status').textContent = '录音中 · ' + seconds + ' / ' + maxSeconds + ' 秒';
      };
      tick();
      session.timer = setInterval(tick, 250);
    } catch (err) {
      fail(session, err.name === 'NotAllowedError' ? '请允许本站使用麦克风后重试' : '麦克风不可用，请检查设备');
    }
  };
  $('voice-use').onclick = () => {
    const file = active?.file;
    cancel();
    if (file && !trigger.disabled) attach(file);
  };
  $('voice-stop').onclick = finish;
  $('voice-cancel').onclick = dialog.oncancel = cancel;
  window.addEventListener('pagehide', cancel);
  function stopCapture() {
    if (active && !active.file) cancel();
  }
  window.addEventListener('qclb-background', stopCapture);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stopCapture();
  });
  return cancel;
}
