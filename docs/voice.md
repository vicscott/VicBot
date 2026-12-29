# Voice input

VicBot can turn a short recording into text in the web composer and in Telegram. Voice is a thin
client of one OpenAI-compatible speech-to-text endpoint: VicBot does not ship a model, keep an audio
archive or automatically send the transcript.

The composer adds the recognized text at the cursor. You still review and send it yourself. A
Telegram voice note is acknowledged as `Heard: …` and then goes through the same text intake as a
typed message.

## Configure

Set one endpoint before the daemon starts:

```sh
VICBOT_ASR_URL='https://asr.example.com/v1/audio/transcriptions' \
VICBOT_ASR_API_KEY='your-key' \
VICBOT_ASR_MODEL='whisper-1' \
VICBOT_ASR_LANGUAGE='zh' \
bun start
```

The endpoint must accept an OpenAI-style multipart transcription request with `file`, `model`,
`response_format=json`, and optional `language` and `prompt`, and return JSON with a `text` field.
The API key is optional, so a local server on the same host can run without authentication.

If `VICBOT_ASR_URL` is unset but `OPENAI_API_KEY` is present, VicBot uses
`https://api.openai.com/v1/audio/transcriptions`. This is a convenience and may incur provider
charges. Set an explicit endpoint to choose a different provider.

| Variable | Default | Meaning |
|---|---|---|
| `VICBOT_ASR_URL` | OpenAI only when `OPENAI_API_KEY` is set | OpenAI-compatible transcription endpoint. Plain HTTP is accepted for a trusted local server; URL credentials are rejected. |
| `VICBOT_ASR_API_KEY` | `OPENAI_API_KEY` | Bearer token sent to the endpoint. Never returned by `/v1/meta`. |
| `VICBOT_ASR_MODEL` | `whisper-1` | Model name sent in the multipart form. |
| `VICBOT_ASR_LANGUAGE` | provider default | Optional ISO language such as `zh`, `en` or `zh-CN`. |
| `VICBOT_ASR_PROMPT` | none | Optional provider prompt for vocabulary or spelling. It is sent on every request. |
| `VICBOT_ASR_MAX_BYTES` | 20 MiB | Per-recording cap, at most 25 MiB. |
| `VICBOT_ASR_TIMEOUT_MS` | 90000 | Provider request and response timeout, at most 10 minutes. |

For a service, export these variables before `vic service print` or `vic service install`; the
generated unit/plist/task preserves them. The service file can then contain the provider API key,
so keep it readable only by you (`chmod 600`).

The `/v1/meta` response includes `capabilities.transcription` with `enabled`, `maxBytes` and the
model name. The microphone control is hidden when no endpoint is configured.

## Browser requirements

- The page must be a secure context: HTTPS or `http://localhost`.
- The device must have standard or full scope; a notify-only pairing cannot call the endpoint.
- The browser must support `MediaRecorder` and `navigator.mediaDevices.getUserMedia`.
- Chrome, Edge and Safari normally record to WebM/Opus or MP4/M4A. VicBot accepts WebM, Ogg,
  MP4/M4A, MP3, WAV and FLAC.
- Composer recordings stop at 10 minutes or at the configured byte cap, whichever comes first.

If the microphone is unavailable, check browser permission, the page origin and the pairing scope
before changing the server.

## Privacy and storage

The recording is held in browser memory and sent in one request to the VicBot daemon, which forwards
it to the configured provider. VicBot does not write the audio or transcript to its database,
attachment store, memory or logs. The transcript exists only in the composer until you send it, or
in the normal message record after you send it.

The provider necessarily sees the audio and any configured prompt. Its retention, training and
regional-processing rules apply. Do not dictate passwords, one-time codes, payment details or
material you would not trust that provider to process.

## Telegram

A Telegram voice note is downloaded from Telegram's Bot API, bounded by `VICBOT_ASR_MAX_BYTES`, and
transcribed. Telegram also sees the audio. The bot replies `Heard: …` before framing the text as the
message body, so commands such as `/status` and `/paper` work when spoken.

Telegram prefixes the download path with its bot token. The bridge verifies that path, refuses
redirects and never puts the token in an error or log.

## API

`POST /v1/transcribe` takes the raw audio body and a `Content-Type` such as
`audio/webm;codecs=opus`. An optional `?language=zh-CN` overrides the configured default. It returns:

```json
{
  "text": "Summarize the attached paper.",
  "model": "whisper-1",
  "provider": "asr.example.com"
}
```

The route needs standard scope. It rejects an unsupported media type with 415, an over-limit body
with 413, a missing or empty body with 400, a provider failure with 502 and an unconfigured host with
503. The body is bounded while it is read rather than after it is buffered.

## Limits

- There is no built-in recognizer and no realtime streaming. The client uploads one finished clip.
- Accuracy, punctuation, language coverage and diarization depend entirely on the provider.
- No audio is retained, so there is no recording history or retry from an earlier clip.
- The transcript is inserted, not sent. Sending remains your action.
- Only Telegram voice notes are integrated on the chat side. WeChat voice messages are not
  transcribed by the official-account bridge.
- The browser and API paths are covered by automated tests with a mocked provider. A live provider,
  browser microphone and real Telegram note still need a deployment smoke test.

## Files and tests

- `src/transcribe.ts` — endpoint configuration, type and size checks, timeout, bounded response,
  key redaction and the OpenAI-compatible request.
- `src/server.ts` — `POST /v1/transcribe` and the `/v1/meta` capability.
- `ui/features/thread/voice.ts` and `composer.ts` — recording, limits, upload and cursor insertion.
- `src/telegram.ts` — bounded voice-note download and text framing.
- `tests/transcribe.test.ts` and the voice case in `tests/telegram.test.ts`.
