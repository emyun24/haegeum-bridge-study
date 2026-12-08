(() => {
  'use strict';

  const sampleRate = 22050;
  const minSeconds = 0.8;
  const maxSeconds = 60;
  const maxFileSize = 100 * 1024 * 1024;
  const takeCount = 5;
  const fileTypes = 'audio/*,.m4a,.wav,.mp3,.aac,.ogg,.oga,.flac,.webm,.mp4';

  function toInt16(value) {
    return Math.round(Math.max(-1, Math.min(1, value)) * (value < 0 ? 32768 : 32767));
  }

  function samplesToUrl(samples) {
    const bytes = new ArrayBuffer(44 + samples.length * 2);
    const view = new DataView(bytes);
    const tag = (at, text) => {
      for (let i = 0; i < text.length; i++) view.setUint8(at + i, text.charCodeAt(i));
    };
    tag(0, 'RIFF');
    view.setUint32(4, bytes.byteLength - 8, true);
    tag(8, 'WAVE');
    tag(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, 2 * sampleRate, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    tag(36, 'data');
    view.setUint32(40, samples.length * 2, true);
    for (let i = 0; i < samples.length; i++) view.setInt16(44 + 2 * i, toInt16(samples[i]), true);
    return URL.createObjectURL(new Blob([bytes], {type: 'audio/wav'}));
  }

  async function digestOf(bytes) {
    if (window.crypto?.subtle) {
      const result = await window.crypto.subtle.digest('SHA-256', bytes);
      return Array.from(new Uint8Array(result), b => b.toString(16).padStart(2, '0')).join('');
    }
    // Local HTTP can still accept files. Include length and two checksums there.
    let first = 2166136261, second = 5381;
    for (const value of new Uint8Array(bytes)) {
      first = Math.imul(first ^ value, 16777619);
      second = Math.imul(second, 33) ^ value;
    }
    return [bytes.byteLength, first >>> 0, second >>> 0].join('-');
  }

  async function decodeFile(file) {
    if (!file?.size || file.size > maxFileSize) {
      throw new Error('비어 있지 않은 100 MB 이하의 녹음 파일을 선택해 주세요.');
    }
    const OfflineContext = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    if (!OfflineContext) throw new Error('이 브라우저에서 녹음을 열 수 없습니다. 다른 브라우저에서 다시 시도해 주세요.');
    const bytes = await file.arrayBuffer();
    const digest = await digestOf(bytes);
    let audio;
    try {
      const context = new OfflineContext(1, 1, sampleRate);
      audio = await context.decodeAudioData(bytes);
    } catch {
      throw new Error('녹음을 열 수 없습니다. WAV, M4A 등 이 브라우저에서 재생할 수 있는 파일을 선택해 주세요.');
    }
    if (audio.duration < minSeconds || audio.duration > maxSeconds || !audio.numberOfChannels) {
      throw new Error('한 번의 연주 길이는 0.8~60초여야 합니다.');
    }
    const samples = new Float32Array(audio.length);
    for (let ch = 0; ch < audio.numberOfChannels; ch++) {
      const channel = audio.getChannelData(ch);
      for (let i = 0; i < samples.length; i++) samples[i] += channel[i] / audio.numberOfChannels;
    }
    return {
      samples, name: file.name || '현장 녹음', digest,
      pcmDigest: await pcmDigest(samples), duration: audio.duration
    };
  }

  async function pcmDigest(samples) {
    let sum = 0, energy = 0;
    const pcm = new Int16Array(samples.length);
    for (let i = 0; i < samples.length; i++) {
      const value = samples[i];
      sum += value;
      energy += value * value;
      pcm[i] = toInt16(value);
    }
    const variance = energy / samples.length - (sum / samples.length) ** 2;
    if (!Number.isFinite(variance) || variance < 1e-10) {
      throw new Error('녹음에서 소리가 감지되지 않았습니다. 마이크 입력과 연주 소리를 확인해 주세요.');
    }
    return digestOf(pcm.buffer);
  }

  function compatibleRecorder(stream) {
    const Recorder = window.MediaRecorder;
    for (const mimeType of ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus', 'audio/webm']) {
      if (!Recorder.isTypeSupported?.(mimeType)) continue;
      try { return new Recorder(stream, {mimeType}); } catch { /* Try the next supported container. */ }
    }
    return new Recorder(stream);
  }

  function microphoneError(error) {
    if (['NotAllowedError', 'SecurityError'].includes(error.name)) {
      return '마이크 접근이 허용되지 않았습니다. 브라우저에서 마이크를 허용하거나 파일을 선택해 주세요.';
    }
    if (error.name === 'NotFoundError') return '연결된 마이크가 없습니다. 마이크를 연결하거나 파일을 선택해 주세요.';
    return '마이크로 녹음할 수 없습니다. 입력 장치를 확인하거나 파일을 선택해 주세요.';
  }

  const stopTracks = stream => stream?.getTracks().forEach(track => track.stop());

  function init(container, {onChange = () => {}} = {}) {
    const takes = Array(takeCount).fill(null);
    let enabled = true;
    let active = null;
    container.classList.add('field-recordings');
    container.replaceChildren();
    const guidance = document.createElement('p');
    guidance.className = 'fr-guide';
    guidance.textContent = '같은 조건에서 유현과 중현을 차례로 연주하고, 이 연주를 다섯 번 반복해 주세요. 각 회차는 현장에서 녹음하거나 별도 파일을 선택할 수 있습니다.';
    container.append(guidance);

    function button(label, action) {
      const element = document.createElement('button');
      element.type = 'button';
      element.dataset.action = action;
      element.textContent = label;
      return element;
    }

    const rows = takes.map((_, index) => {
      const row = document.createElement('div');
      row.className = 'fr-row';
      row.dataset.take = String(index + 1);
      row.setAttribute('role', 'group');
      row.setAttribute('aria-label', (index + 1) + '회차 녹음');
      const heading = document.createElement('div');
      heading.className = 'fr-heading';
      const title = document.createElement('strong');
      title.textContent = (index + 1) + '회차';
      const detail = document.createElement('span');
      detail.className = 'fr-detail';
      heading.append(title, detail);
      const actions = document.createElement('div');
      actions.className = 'fr-actions';
      const mic = button('녹음 시작', 'record');
      const upload = button('파일 선택', 'upload');
      const cancel = button('취소', 'cancel');
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = fileTypes;
      input.hidden = true;
      input.setAttribute('aria-label', (index + 1) + '회차 연주 파일');
      const message = document.createElement('span');
      message.className = 'fr-message';
      message.setAttribute('role', 'status');
      const player = document.createElement('audio');
      player.controls = true;
      player.preload = 'metadata';
      player.hidden = true;
      player.setAttribute('aria-label', (index + 1) + '회차 원음 듣기');
      actions.append(mic, upload, cancel, input);
      row.append(heading, actions, player, message);
      container.append(row);
      upload.onclick = () => input.click();
      input.onchange = () => {
        const file = input.files[0];
        input.value = '';
        if (file && enabled && !active) void read(begin(index, 'decoding'), file);
      };
      mic.onclick = () => {
        if (active?.index === index && active.phase === 'recording') stopRecording(active);
        else if (enabled && !active) void startMic(index);
      };
      cancel.onclick = () => cancelActive();
      return {row, detail, mic, upload, cancel, message, player, input};
    });

    function render() {
      rows.forEach((r, index) => {
        const take = takes[index];
        const phase = active?.index === index ? active.phase : '';
        r.row.dataset.phase = phase;
        r.detail.textContent = take ? take.name + ' · ' + take.duration.toFixed(1) + '초' : '';
        r.mic.textContent = phase === 'recording' ? '녹음 종료' : take ? '다시 녹음' : '녹음 시작';
        r.mic.disabled = !enabled || (!!active && phase !== 'recording');
        r.upload.textContent = take ? '파일 교체' : '파일 선택';
        r.upload.hidden = !!phase;
        r.upload.disabled = r.input.disabled = !enabled || !!active;
        r.cancel.hidden = !phase;
        r.player.hidden = !take;
        if (phase === 'permission') r.message.textContent = '마이크 접근을 허용해 주세요.';
        if (phase === 'decoding') r.message.textContent = '녹음을 확인하고 있습니다.';
      });
    }

    function notify() {
      render();
      onChange({count: takes.filter(Boolean).length, busy: !!active});
    }

    function begin(index, phase) {
      const op = {index, phase};
      active = op;
      if (index >= 0) rows[index].message.dataset.error = 'false';
      notify();
      return op;
    }

    function release(op) {
      clearTimeout(op.limit);
      clearInterval(op.ticker);
      const recorder = op.recorder;
      if (recorder && recorder.state !== 'inactive') {
        try { recorder.stop(); } catch { /* The input device may already have stopped. */ }
      }
      stopTracks(op.stream);
    }

    function finish(op, text = '', error = false, announce = true) {
      if (op !== active) return;
      active = null;
      release(op);
      const message = rows[op.index]?.message;
      if (message) {
        message.textContent = text;
        message.dataset.error = String(error);
      }
      if (announce) notify();
    }

    function cancelActive() {
      if (active) finish(active, '취소했습니다.');
    }

    function discard(index) {
      if (!takes[index]) return;
      const player = rows[index].player;
      player.pause();
      player.removeAttribute('src');
      player.load();
      URL.revokeObjectURL(takes[index].url);
      takes[index] = null;
    }

    async function read(op, file) {
      try {
        const take = await decodeFile(file);
        if (active !== op) return;
        const duplicate = takes.findIndex((item, i) => i !== op.index && item &&
          (item.digest === take.digest || item.pcmDigest === take.pcmDigest));
        if (duplicate !== -1) throw new Error((duplicate + 1) + '회차와 같은 녹음입니다. 따로 연주한 녹음을 선택해 주세요.');
        take.url = samplesToUrl(take.samples);
        discard(op.index);
        takes[op.index] = take;
        rows[op.index].player.src = take.url;
        finish(op, '등록했습니다.');
      } catch (error) {
        finish(op, error.message || '녹음을 확인할 수 없습니다. 다른 파일을 선택해 주세요.', true);
      }
    }

    function stopRecording(op) {
      if (active !== op || op.phase !== 'recording') return;
      op.phase = 'decoding';
      release(op);
      render();
    }

    async function startMic(index) {
      const op = begin(index, 'permission');
      if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
        finish(op, '이 화면에서 마이크를 사용할 수 없습니다. 브라우저에서 HTTPS 주소를 직접 열거나 파일을 선택해 주세요.', true);
        return;
      }
      try {
        document.querySelectorAll('audio').forEach(player => player.pause());
        const stream = await navigator.mediaDevices.getUserMedia({audio: {
          channelCount: {ideal: 1}, autoGainControl: false, echoCancellation: false, noiseSuppression: false
        }});
        if (active !== op) { stopTracks(stream); return; }
        op.stream = stream;
        const recorder = compatibleRecorder(stream);
        op.recorder = recorder;
        const chunks = [];
        recorder.ondataavailable = event => { if (event.data.size && active === op) chunks.push(event.data); };
        recorder.onerror = event => finish(op, microphoneError(event.error || {}), true);
        recorder.onstop = () => {
          stopTracks(stream);
          if (active !== op) return;
          op.phase = 'decoding';
          clearInterval(op.ticker);
          clearTimeout(op.limit);
          render();
          void read(op, new Blob(chunks, {type: recorder.mimeType || chunks[0]?.type || ''}));
        };
        recorder.start();
        op.phase = 'recording';
        const start = performance.now();
        const tick = () => {
          rows[index].message.textContent = '녹음 중 · ' + Math.floor((performance.now() - start) / 1000) + '초';
        };
        tick();
        op.ticker = setInterval(tick, 1000);
        // Leave room for codec padding at the 60-second analysis limit.
        op.limit = setTimeout(() => stopRecording(op), (maxSeconds - 0.4) * 1000);
        render();
      } catch (error) {
        finish(op, microphoneError(error), true);
      }
    }

    window.addEventListener('pagehide', cancelActive);
    notify();
    return {
      getTakes: () => takes.map(take => take?.samples || null),
      async setTakes(saved) {
        if (!Array.isArray(saved) || saved.length !== takeCount) throw new Error('다섯 회차의 녹음 상태가 필요합니다.');
        if (active) finish(active, '', false, false);
        const op = begin(-1, 'restoring');
        const replacements = [];
        try {
          const seen = new Set();
          for (const samples of saved) {
            if (active !== op) return false;
            if (samples == null) { replacements.push(null); continue; }
            if (!(samples instanceof Float32Array) || samples.length < sampleRate * minSeconds ||
                samples.length > sampleRate * maxSeconds) throw new Error('저장된 녹음을 열 수 없습니다.');
            const hash = await pcmDigest(samples);
            if (seen.has(hash)) throw new Error('저장된 회차에 같은 녹음이 두 번 들어 있습니다.');
            seen.add(hash);
            replacements.push({samples, name: '저장된 녹음', digest: null, pcmDigest: hash,
              duration: samples.length / sampleRate});
          }
          if (active !== op) return false;
          for (const take of replacements) if (take) take.url = samplesToUrl(take.samples);
          replacements.forEach((take, index) => {
            discard(index);
            takes[index] = take;
            if (take) rows[index].player.src = take.url;
            rows[index].message.textContent = '';
            rows[index].message.dataset.error = 'false';
          });
          finish(op);
          return true;
        } catch (error) {
          for (const take of replacements) if (take?.url) URL.revokeObjectURL(take.url);
          if (active !== op) return false;
          finish(op);
          throw error;
        }
      },
      reset() {
        if (active) finish(active, '', false, false);
        rows.forEach((r, index) => {
          discard(index);
          r.message.textContent = '';
          r.message.dataset.error = 'false';
        });
        notify();
      },
      setEnabled(value) {
        enabled = Boolean(value);
        if (!enabled && active?.phase !== 'restoring') cancelActive();
        render();
      }
    };
  }

  window.FieldRecordings = {init, decodeFile, samplesToUrl, sampleRate};
})();
