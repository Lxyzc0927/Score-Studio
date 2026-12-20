// 一个连接只演奏一个预设。浏览器只持有一小段待播放的立体声音频。
export class CloudStage {
  constructor(ctx, master, value, disconnected) {
    this.ctx = ctx;
    this.master = master;
    this.value = value;
    this.sources = new Set();
    this.epoch = 0;
    this.next = 0;
    const url = new URL("/api/stage/play",location.href);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const ws = this.ws = new WebSocket(url);
    ws.binaryType = "arraybuffer";
    this.ready = new Promise((resolve,reject) => {
      const timeout = setTimeout(() => ws.close(),120000);
      ws.onopen = () => this.send(["select",value]);
      ws.onmessage = ({ data }) => {
        if (typeof data === "string" && JSON.parse(data).ready === value) {
          clearTimeout(timeout);
          this.active = true;
          resolve();
        } else if (this.active && data instanceof ArrayBuffer) this.play(data);
      };
      ws.onclose = () => {
        clearTimeout(timeout);
        this.flush();
        if (!this.closed && this.active) disconnected();
        reject(Error("云端音色未连接"));
      };
    });
  }

  send(message) {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(message));
  }

  note(key,velocity,delay,duration) {
    this.send(["on",0,key,Math.min(127,Math.max(1,Math.round(127 * velocity))),
      Math.min(1000,Math.max(0,Math.round(delay * 1000 - 120))),
      Math.min(60000,Math.max(1,Math.round(duration * 1000)))]);
  }

  play(data) {
    if (this.closed || data.byteLength !== 2564 || new DataView(data).getUint32(0,true) !== this.epoch) return;
    const { ctx } = this;
    if (ctx.state !== "running" || this.next > ctx.currentTime + 0.45) return;
    const pcm = new Int16Array(data,4);
    const audio = ctx.createBuffer(2,640,32000);
    for (let ch = 0; ch < 2; ch++) {
      const dest = audio.getChannelData(ch);
      for (let i = 0; i < dest.length; i++) dest[i] = pcm[i*2+ch] / 32768;
    }
    const source = ctx.createBufferSource();
    source.buffer = audio;
    source.connect(this.master);
    this.sources.add(source);
    source.onended = () => this.sources.delete(source);
    if (this.next < ctx.currentTime + 0.003) this.next = ctx.currentTime + 0.065;
    source.start(this.next);
    this.next += audio.duration;
  }

  flush() {
    for (const source of this.sources) source.stop();
    this.sources.clear();
    this.next = 0;
  }

  stop() {
    this.epoch = (this.epoch + 1) >>> 0;
    this.send(["stop"]);
    this.flush();
  }

  close() {
    this.closed = true;
    this.flush();
    this.ws.close();
  }
}
