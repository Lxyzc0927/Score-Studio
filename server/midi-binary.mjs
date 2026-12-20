/**
 * 纯 Node.js 零依赖 Standard MIDI File (SMF Type 0 / Type 1) 二进制编解码器
 * 支持多轨、Running Status、Tempo (0xFF 0x51)、TimeSig (0xFF 0x58)、KeySig (0xFF 0x59)、
 * TrackName (0xFF 0x03)、ProgramChange (0xC0)、CC64 延音踏板 (0xB0)、NoteOn/NoteOff 与精确时间轴换算。
 */

function encodeVlq(value) {
  let v = Math.max(0, Math.floor(value));
  const bytes = [v & 0x7f];
  v >>= 7;
  while (v > 0) {
    bytes.push((v & 0x7f) | 0x80);
    v >>= 7;
  }
  bytes.reverse();
  return bytes;
}

function readVlq(buf, offset) {
  let value = 0;
  let pos = offset;
  for (let i = 0; i < 4; i++) {
    if (pos >= buf.length) throw new Error('MIDI VLQ 越界');
    const b = buf[pos++];
    value = (value << 7) | (b & 0x7f);
    if ((b & 0x80) === 0) break;
  }
  return { value, nextOffset: pos };
}

function writeUInt16BE(v) {
  return [(v >> 8) & 0xff, v & 0xff];
}

function writeUInt32BE(v) {
  return [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
}

/**
 * 解析标准 MIDI 二进制 Buffer 为结构化对象
 */
export function parseMidiBuffer(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buf.length < 14 || buf.toString('ascii', 0, 4) !== 'MThd') {
    throw new Error('无效的 MIDI 文件头（缺少 MThd 标识）');
  }

  const headerLen = buf.readUInt32BE(4);
  const format = buf.readUInt16BE(8);
  const trackCount = buf.readUInt16BE(10);
  const division = buf.readUInt16BE(12);
  if (division & 0x8000) {
    throw new Error('暂不支持 SMPTE 时间码格式的 MIDI 文件');
  }
  const ppq = division || 480;

  let offset = 8 + headerLen;
  const tempos = [];
  const timeSignatures = [];
  const keySignatures = [];
  const tracks = [];

  for (let t = 0; t < trackCount && offset + 8 <= buf.length; t++) {
    const chunkId = buf.toString('ascii', offset, offset + 4);
    const chunkLen = buf.readUInt32BE(offset + 4);
    offset += 8;
    const chunkEnd = Math.min(buf.length, offset + chunkLen);

    if (chunkId !== 'MTrk') {
      offset = chunkEnd;
      continue;
    }

    let pos = offset;
    let tick = 0;
    let runningStatus = 0;
    let trackName = '';
    const rawNotes = [];
    const openNotes = new Map(); // `${ch}:${pitch}` -> stack of { startTick, velocity, channel, midi }
    const controlChanges = [];
    const pitchBends = [];
    const programChanges = [];
    const channelsUsed = new Set();

    while (pos < chunkEnd) {
      const vlq = readVlq(buf, pos);
      tick += vlq.value;
      pos = vlq.nextOffset;
      if (pos >= chunkEnd) break;

      let status = buf[pos];
      if (status < 0x80) {
        if (!runningStatus) break;
        status = runningStatus;
      } else {
        pos++;
        if (status < 0xf0) runningStatus = status;
      }

      if (status === 0xff) {
        if (pos >= chunkEnd) break;
        const metaType = buf[pos++];
        const lenRes = readVlq(buf, pos);
        pos = lenRes.nextOffset;
        const dataEnd = Math.min(chunkEnd, pos + lenRes.value);
        const data = buf.subarray(pos, dataEnd);
        pos = dataEnd;

        if (metaType === 0x03 && !trackName) {
          trackName = data.toString('utf8').replace(/\0/g, '').trim();
        } else if (metaType === 0x51 && data.length >= 3) {
          const usPerQuarter = (data[0] << 16) | (data[1] << 8) | data[2];
          if (usPerQuarter > 0) {
            tempos.push({ tick, bpm: 60_000_000 / usPerQuarter, usPerQuarter });
          }
        } else if (metaType === 0x58 && data.length >= 2) {
          timeSignatures.push({
            tick,
            numerator: data[0],
            denominator: 1 << data[1]
          });
        } else if (metaType === 0x59 && data.length >= 2) {
          const fifths = data[0] > 127 ? data[0] - 256 : data[0];
          const mode = data[1] === 1 ? 'minor' : 'major';
          keySignatures.push({ tick, fifths, mode });
        } else if (metaType === 0x2f) {
          break;
        }
        continue;
      }

      if (status === 0xf0 || status === 0xf7) {
        const lenRes = readVlq(buf, pos);
        pos = Math.min(chunkEnd, lenRes.nextOffset + lenRes.value);
        continue;
      }

      const eventType = status & 0xf0;
      const channel = status & 0x0f;

      if (eventType === 0x80 || eventType === 0x90) {
        if (pos + 1 >= chunkEnd) break;
        const pitch = buf[pos++];
        const velocity = buf[pos++];
        channelsUsed.add(channel);
        const key = `${channel}:${pitch}`;

        if (eventType === 0x90 && velocity > 0) {
          let stack = openNotes.get(key);
          if (!stack) {
            stack = [];
            openNotes.set(key, stack);
          }
          stack.push({ startTick: tick, velocity, channel, midi: pitch });
        } else {
          const stack = openNotes.get(key);
          if (stack && stack.length > 0) {
            const started = stack.shift();
            rawNotes.push({
              midi: started.midi,
              channel: started.channel,
              velocity: started.velocity,
              startTick: started.startTick,
              durationTicks: Math.max(1, tick - started.startTick)
            });
          }
        }
      } else if (eventType === 0xa0 || eventType === 0xb0 || eventType === 0xe0) {
        if (pos + 1 >= chunkEnd) break;
        const d1 = buf[pos++];
        const d2 = buf[pos++];
        if (eventType === 0xb0) {
          channelsUsed.add(channel);
          controlChanges.push({ tick, channel, controller: d1, value: d2 });
        } else if (eventType === 0xe0) {
          channelsUsed.add(channel);
          pitchBends.push({ tick, channel, value: (d2 << 7) | d1 });
        }
      } else if (eventType === 0xc0 || eventType === 0xd0) {
        if (pos >= chunkEnd) break;
        const d1 = buf[pos++];
        if (eventType === 0xc0) {
          channelsUsed.add(channel);
          programChanges.push({ tick, channel, program: d1 });
        }
      }
    }

    // 关闭任何未收到 NoteOff 的悬挂音符
    for (const stack of openNotes.values()) {
      for (const started of stack) {
        rawNotes.push({
          midi: started.midi,
          channel: started.channel,
          velocity: started.velocity,
          startTick: started.startTick,
          durationTicks: Math.max(ppq / 2, tick - started.startTick)
        });
      }
    }

    rawNotes.sort((a, b) => a.startTick - b.startTick || a.midi - b.midi);

    tracks.push({
      index: t,
      name: trackName,
      channels: [...channelsUsed].sort((a, b) => a - b),
      program: programChanges[0]?.program ?? 0,
      programChanges,
      controlChanges,
      pitchBends,
      notes: rawNotes
    });

    offset = chunkEnd;
  }

  tempos.sort((a, b) => a.tick - b.tick);
  if (tempos.length === 0 || tempos[0].tick > 0) {
    tempos.unshift({ tick: 0, bpm: 120, usPerQuarter: 500_000 });
  }
  timeSignatures.sort((a, b) => a.tick - b.tick);
  if (timeSignatures.length === 0) {
    timeSignatures.push({ tick: 0, numerator: 4, denominator: 4 });
  }
  keySignatures.sort((a, b) => a.tick - b.tick);
  if (keySignatures.length === 0) {
    keySignatures.push({ tick: 0, fifths: 0, mode: 'major' });
  }

  // 计算每个事件的秒级时间戳
  const tickToSeconds = buildTickToSecondsConverter(ppq, tempos);
  let maxTick = 0;
  for (const tr of tracks) {
    for (const n of tr.notes) {
      n.time = tickToSeconds(n.startTick);
      n.duration = Math.max(0.02, tickToSeconds(n.startTick + n.durationTicks) - n.time);
      if (n.startTick + n.durationTicks > maxTick) {
        maxTick = n.startTick + n.durationTicks;
      }
    }
    for (const cc of tr.controlChanges) {
      cc.time = tickToSeconds(cc.tick);
    }
    for (const bend of tr.pitchBends) bend.time = tickToSeconds(bend.tick);
  }

  return {
    format,
    ppq,
    tempos,
    timeSignatures,
    keySignatures,
    tracks,
    durationSeconds: tickToSeconds(maxTick),
    totalTicks: maxTick
  };
}

export function buildTickToSecondsConverter(ppq, tempos) {
  const sorted = [...tempos].sort((a, b) => a.tick - b.tick);
  if (sorted.length === 0 || sorted[0].tick > 0) {
    sorted.unshift({ tick: 0, bpm: 120, usPerQuarter: 500_000 });
  }

  const segments = [];
  let accSec = 0;
  for (let i = 0; i < sorted.length; i++) {
    const cur = sorted[i];
    if (i > 0) {
      const prev = sorted[i - 1];
      const dtTicks = Math.max(0, cur.tick - prev.tick);
      accSec += (dtTicks / ppq) * (60 / prev.bpm);
    }
    segments.push({ tick: cur.tick, bpm: cur.bpm, sec: accSec });
  }

  return function tickToSeconds(targetTick) {
    const t = Math.max(0, targetTick);
    let seg = segments[0];
    for (let i = 1; i < segments.length; i++) {
      if (segments[i].tick <= t) seg = segments[i];
      else break;
    }
    return seg.sec + ((t - seg.tick) / ppq) * (60 / seg.bpm);
  };
}

/**
 * 将结构化乐轨数据编码为标准 Type-1 MIDI 二进制 Buffer
 * @param {object} spec
 * @param {number} [spec.ppq=480]
 * @param {Array<{tick:number, bpm:number}>} [spec.tempos]
 * @param {Array<{tick:number, numerator:number, denominator:number}>} [spec.timeSignatures]
 * @param {Array<{tick:number, fifths:number, mode:'major'|'minor'}>} [spec.keySignatures]
 * @param {Array<{name:string, channel:number, program:number, notes:Array<{midi:number, startTick:number, durationTicks:number, velocity:number}>, controlChanges?:Array<{tick:number, controller:number, value:number}>}>} spec.tracks
 */
export function encodeMidiBuffer(spec) {
  const ppq = spec.ppq || 480;
  const tempos = spec.tempos?.length ? spec.tempos : [{ tick: 0, bpm: 72 }];
  const timeSignatures = spec.timeSignatures?.length
    ? spec.timeSignatures
    : [{ tick: 0, numerator: 4, denominator: 4 }];
  const keySignatures = spec.keySignatures?.length
    ? spec.keySignatures
    : [{ tick: 0, fifths: 0, mode: 'major' }];

  const encodedTracks = [];

  // Track 0: Conductor Track (Tempo / TimeSig / KeySig)
  const conductorEvents = [];
  for (const ts of timeSignatures) {
    const denomPow = Math.round(Math.log2(ts.denominator || 4));
    conductorEvents.push({
      tick: Math.max(0, Math.round(ts.tick || 0)),
      order: 0,
      bytes: [0xff, 0x58, 0x04, ts.numerator || 4, denomPow, 24, 8]
    });
  }
  for (const ks of keySignatures) {
    const sf = ks.fifths < 0 ? 256 + ks.fifths : ks.fifths;
    const mi = ks.mode === 'minor' ? 1 : 0;
    conductorEvents.push({
      tick: Math.max(0, Math.round(ks.tick || 0)),
      order: 1,
      bytes: [0xff, 0x59, 0x02, sf & 0xff, mi]
    });
  }
  for (const tp of tempos) {
    const bpm = Math.max(20, Math.min(300, Number(tp.bpm) || 72));
    const us = Math.round(60_000_000 / bpm);
    conductorEvents.push({
      tick: Math.max(0, Math.round(tp.tick || 0)),
      order: 2,
      bytes: [0xff, 0x51, 0x03, (us >> 16) & 0xff, (us >> 8) & 0xff, us & 0xff]
    });
  }
  encodedTracks.push(serializeTrackEvents(conductorEvents));

  // Instrument Tracks
  for (const tr of spec.tracks || []) {
    const ch = Math.max(0, Math.min(15, Number(tr.channel) || 0));
    const events = [];

    if (tr.name) {
      const nameBytes = [...Buffer.from(String(tr.name), 'utf8')];
      events.push({
        tick: 0,
        order: 0,
        bytes: [0xff, 0x03, ...encodeVlq(nameBytes.length), ...nameBytes]
      });
    }

    if (ch !== 9) {
      const prog = Math.max(0, Math.min(127, Number(tr.program) || 0));
      events.push({
        tick: 0,
        order: 1,
        bytes: [0xc0 | ch, prog]
      });
    }

    // 初始音量 CC7 = 100 & 声像居中 CC10 = 64
    events.push({ tick: 0, order: 2, bytes: [0xb0 | ch, 7, 100] });

    for (const cc of tr.controlChanges || []) {
      const tick = Math.max(0, Math.round(cc.tick || 0));
      const ctrl = Math.max(0, Math.min(127, Number(cc.controller) || 64));
      const val = Math.max(0, Math.min(127, Number(cc.value) || 0));
      events.push({
        tick,
        order: val === 0 ? 3 : 4, // 踏板抬起先于同拍踏下，避免延音断档
        bytes: [0xb0 | ch, ctrl, val]
      });
    }

    // 在同拍的新起音之前先设置弯音，释放后回到中心，防止下一句跑调。
    for (const bend of tr.pitchBends || []) {
      const value = Math.min(16383, Math.max(0, Math.round(bend.value)));
      events.push({
        tick: Math.max(0, Math.round(bend.tick)),
        order: 5.5,
        bytes: [0xe0 | ch, value & 127, (value >> 7) & 127]
      });
    }
    for (const note of tr.notes || []) {
      const midi = Math.max(0, Math.min(127, Math.round(note.midi)));
      const startTick = Math.max(0, Math.round(note.startTick));
      const dur = Math.max(1, Math.round(note.durationTicks));
      const vel = Math.max(1, Math.min(127, Math.round(note.velocity ?? 76)));
      events.push({
        tick: startTick,
        order: 6,
        bytes: [0x90 | ch, midi, vel]
      });
      events.push({
        tick: startTick + dur,
        order: 5, // 同 tick 时先 NoteOff 再 NoteOn，防止重音截断
        bytes: [0x80 | ch, midi, 0]
      });
    }

    encodedTracks.push(serializeTrackEvents(events));
  }

  const header = Buffer.from([
    0x4d, 0x54, 0x68, 0x64, // MThd
    ...writeUInt32BE(6),
    ...writeUInt16BE(1), // Type 1
    ...writeUInt16BE(encodedTracks.length),
    ...writeUInt16BE(ppq)
  ]);

  return Buffer.concat([header, ...encodedTracks]);
}

function serializeTrackEvents(events) {
  events.sort((a, b) => a.tick - b.tick || a.order - b.order);
  const bytes = [];
  let prevTick = 0;

  for (const ev of events) {
    const delta = Math.max(0, ev.tick - prevTick);
    prevTick = ev.tick;
    bytes.push(...encodeVlq(delta), ...ev.bytes);
  }
  // End of Track
  bytes.push(0x00, 0xff, 0x2f, 0x00);

  return Buffer.from([
    0x4d, 0x54, 0x72, 0x6b, // MTrk
    ...writeUInt32BE(bytes.length),
    ...bytes
  ]);
}
