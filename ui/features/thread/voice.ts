import { api } from "../../core/connection";
import { button, errorText, fileSize, h, toast, tr } from "../../core/dom";
import type { View } from "../../core/feature";
import { data } from "../../core/store";

const LONGEST = 10 * 60_000;
const TYPES = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus", "audio/ogg"];

/** Browsers hand out the microphone only on a secure page. */
export const canSpeak = (): boolean => !!data.meta?.capabilities.transcription?.enabled && isSecureContext && "MediaRecorder" in window && !!navigator.mediaDevices?.getUserMedia;

/** Listens until told to stop, then hands over what was said. Nothing is sent before a person has read it. */
export function listen(host: HTMLElement, heard: (text: string) => void, closed: () => void): View {
  const most = data.meta?.capabilities.transcription?.maxBytes ?? 20e6;
  const words = h("span", "", tr("正在打开麦克风", "Opening the microphone"));
  const stop = new AbortController();
  let recorder: MediaRecorder | null = null;
  let stream: MediaStream | null = null;
  let clock: Timer | undefined;
  const done = button("small primary", tr("说完了", "Done"), () => recorder?.stop());
  done.disabled = true;
  const strip = h("div", "voice", h("i", "ember"), words, button("small", tr("取消", "Cancel"), () => end()), done);
  strip.role = "status";
  host.append(strip);

  const quiet = () => {
    clearInterval(clock);
    for (const track of stream?.getTracks() ?? []) track.stop();
  };
  const end = (problem?: unknown) => {
    if (stop.signal.aborted) return;
    stop.abort();
    quiet();
    strip.remove();
    if (problem) toast(errorText(problem));
    closed();
  };

  const run = async () => {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    if (stop.signal.aborted) return quiet();
    const mimeType = TYPES.find((type) => MediaRecorder.isTypeSupported(type));
    const take = (recorder = new MediaRecorder(stream, mimeType ? { mimeType, audioBitsPerSecond: 128_000 } : undefined));
    const chunks: Blob[] = [];
    const finished = new Promise<void>((resolve, reject) => {
      take.onstop = () => resolve();
      take.onerror = () => reject(new Error(tr("麦克风出了问题，录音停止了。", "The microphone failed and recording stopped.")));
    });
    take.ondataavailable = ({ data: chunk }) => {
      chunks.push(chunk);
      if (chunks.reduce((sum, part) => sum + part.size, 0) >= most && take.state === "recording") take.stop();
    };
    take.start(1000);
    done.disabled = false;
    const from = Date.now();
    const tick = () => {
      const seconds = Math.floor((Date.now() - from) / 1000);
      words.textContent = `${tr("正在听", "Listening")} ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
      if (seconds * 1000 >= LONGEST && take.state === "recording") take.stop();
    };
    tick();
    clock = setInterval(tick, 1000);
    await finished;
    quiet();
    if (stop.signal.aborted) return;
    done.disabled = true;
    words.textContent = tr("正在转成文字", "Turning it into words");
    // The host wants the bare type, without the codec behind it.
    const sound = new Blob(chunks, { type: (take.mimeType || "audio/webm").split(";")[0] });
    if (!sound.size) throw new Error(tr("没有录到声音。", "No sound was recorded."));
    if (sound.size > most) throw new Error(tr(`录音超过 ${fileSize(most)}，分几段说吧。`, `The recording is larger than ${fileSize(most)}. Say it in shorter pieces.`));
    const { text } = await api<{ text: string }>("/v1/transcribe", { body: sound, signal: stop.signal });
    if (!text?.trim()) throw new Error(tr("没有听出文字。", "No words were heard."));
    heard(text.trim());
    end();
  };
  run().catch((err) => end((err as Error).name === "NotAllowedError" ? new Error(tr("没有麦克风权限。请在浏览器设置里允许后再试。", "Microphone access was refused. Allow it in the browser settings, then try again.")) : err));
  return { destroy: () => end() };
}
