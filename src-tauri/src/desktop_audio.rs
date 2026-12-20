//! Native macOS CoreAudio (`AudioToolbox`) microphone capture & streaming PCM player
//! plus Freefall-exact `EnergyVad` & `EarlyTrigger` + audio resampling/WAV utilities.
//!
//! Eliminates WKWebView `getUserMedia` / `AudioWorklet` / App Nap / `ctx.resume()` flaws:
//! - `AudioQueueNewInput`: 24 kHz mono PCM16LE in 40 ms chunks (960 samples = 1,920 bytes),
//!   matching Freefall's `Audio.swift` (`PCMConverter` + `PCMChunker`). CoreAudio's built-in
//!   converter handles 48 kHz / 44.1 kHz / discrete multi-channel devices automatically.
//! - `AudioQueueNewOutput`: streaming 24 kHz mono PCM16LE playback with `<10 ms` `flush()`
//!   for instant barge-in and Esc cancellation (matching Freefall's `VoicePlayer`).
//! - `MicWatch`: 2.0 s stall watchdog (Freefall `MicrophoneAudioWatch`).
//! - `EnergyVad`: 300 ms pre-roll, 90 ms start, 500 ms hangover, fixed `track_steady`
//!   fan/hum noise escape (drops noise instead of sending to STT), and 250 ms early-STT trigger.

use std::collections::VecDeque;
#[cfg(target_os = "macos")]
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

pub const WIRE_SAMPLE_RATE: u32 = 24_000;
pub const CHUNK_MS: u32 = 40;
pub const CHUNK_SAMPLES: usize = (WIRE_SAMPLE_RATE * CHUNK_MS / 1000) as usize; // 960
pub const CHUNK_BYTES: usize = CHUNK_SAMPLES * 2; // 1920 bytes PCM16LE
pub const SILENCE_DBFS: f64 = -55.0;

/// Compute RMS in [0.0, 1.0] for signed 16-bit PCM.
pub fn pcm_rms(samples: &[i16]) -> f64 {
    if samples.is_empty() {
        return 0.0;
    }
    let sum: f64 = samples
        .iter()
        .map(|&s| {
            let f = f64::from(s) / 32768.0;
            f * f
        })
        .sum();
    (sum / samples.len() as f64).sqrt()
}

/// Compute dBFS (clamped at -96 dBFS for digital silence).
pub fn pcm_dbfs(samples: &[i16]) -> f64 {
    let r = pcm_rms(samples);
    if r <= 1e-5 {
        -96.0
    } else {
        (20.0 * r.log10()).max(-96.0)
    }
}

/// Normalized visual level in [0.0, 1.0] (maps -50..0 dBFS linearly, matching Freefall `AudioLevel`).
pub fn visual_level(samples: &[i16]) -> f64 {
    let db = pcm_dbfs(samples);
    ((db + 50.0) / 50.0).clamp(0.0, 1.0)
}

/// Pre-STT silence gate matching Freefall `audio/utterance.py:heard_speech`:
/// true if ANY 30 ms window exceeds `SILENCE_DBFS` (-55 dBFS). Allows crisp 1-word commands!
pub fn heard_speech(samples: &[i16], sample_rate: u32) -> bool {
    let win = ((sample_rate as usize) * 30 / 1000).max(1);
    if samples.len() < win {
        return pcm_dbfs(samples) > SILENCE_DBFS;
    }
    samples.chunks(win).any(|c| pcm_dbfs(c) > SILENCE_DBFS)
}

/// Linear PCM16 mono resampler (e.g. 24 kHz -> 16 kHz for Gemini Live / Qwen / Seed-ASR).
pub fn resample_pcm16(samples: &[i16], from_rate: u32, to_rate: u32) -> Vec<i16> {
    if from_rate == to_rate || samples.is_empty() {
        return samples.to_vec();
    }
    let out_len = ((samples.len() as u64 * u64::from(to_rate)) / u64::from(from_rate)).max(1) as usize;
    let ratio = f64::from(from_rate) / f64::from(to_rate);
    let mut out = Vec::with_capacity(out_len);
    let last_idx = samples.len() - 1;
    for i in 0..out_len {
        let pos = i as f64 * ratio;
        let idx = (pos.floor() as usize).min(last_idx);
        let next = (idx + 1).min(last_idx);
        let frac = pos - idx as f64;
        let v = f64::from(samples[idx]) * (1.0 - frac) + f64::from(samples[next]) * frac;
        out.push(v.round().clamp(-32768.0, 32767.0) as i16);
    }
    out
}

pub fn samples_to_le_bytes(samples: &[i16]) -> Vec<u8> {
    let mut out = Vec::with_capacity(samples.len() * 2);
    for &s in samples {
        out.extend_from_slice(&s.to_le_bytes());
    }
    out
}

pub fn le_bytes_to_samples(bytes: &[u8]) -> Vec<i16> {
    bytes
        .as_chunks::<2>()
        .0
        .iter()
        .map(|&c| i16::from_le_bytes(c))
        .collect()
}

/// Encode mono 16-bit PCM into a standard RIFF/WAV container.
pub fn encode_wav_pcm16(samples: &[i16], sample_rate: u32) -> Vec<u8> {
    let data_bytes = (samples.len() * 2) as u32;
    let byte_rate = sample_rate * 2;
    let mut buf = Vec::with_capacity(44 + data_bytes as usize);
    buf.extend_from_slice(b"RIFF");
    buf.extend_from_slice(&(36 + data_bytes).to_le_bytes());
    buf.extend_from_slice(b"WAVE");
    buf.extend_from_slice(b"fmt ");
    buf.extend_from_slice(&16u32.to_le_bytes()); // PCM chunk size
    buf.extend_from_slice(&1u16.to_le_bytes()); // PCM format
    buf.extend_from_slice(&1u16.to_le_bytes()); // mono
    buf.extend_from_slice(&sample_rate.to_le_bytes());
    buf.extend_from_slice(&byte_rate.to_le_bytes());
    buf.extend_from_slice(&2u16.to_le_bytes()); // block align
    buf.extend_from_slice(&16u16.to_le_bytes()); // bits per sample
    buf.extend_from_slice(b"data");
    buf.extend_from_slice(&data_bytes.to_le_bytes());
    for &s in samples {
        buf.extend_from_slice(&s.to_le_bytes());
    }
    buf
}

/// Clean transcript and check if a whole utterance is a stop command across 11 languages
/// (1:1 Freefall `audio/utterance.py`: EN, ZH, ES, FR, DE, JA, KO, PT, IT, RU, AR).
pub fn is_stop_utterance(text: &str) -> bool {
    let trimmed = text
        .trim()
        .trim_matches(|c: char| {
            matches!(
                c,
                '。' | '！' | '!' | '?' | '？' | '.' | '，' | ',' | ' ' | '\t' | '、' | '；' | ';'
            )
        })
        .to_ascii_lowercase();
    let stripped = trimmed
        .strip_prefix("hey ")
        .or_else(|| trimmed.strip_prefix("ok "))
        .or_else(|| trimmed.strip_prefix("okay "))
        .or_else(|| trimmed.strip_prefix("please "))
        .or_else(|| trimmed.strip_prefix("freefall "))
        .or_else(|| trimmed.strip_prefix("orbit "))
        .or_else(|| trimmed.strip_prefix("请"))
        .unwrap_or(&trimmed)
        .trim();
    matches!(
        stripped,
        // English
        "stop"
            | "stop stop"
            | "stop it"
            | "abort"
            | "halt"
            | "cancel"
            | "freeze"
            | "quit"
            | "never mind"
            | "nevermind"
            // Chinese
            | "停"
            | "停停"
            | "停止"
            | "停下"
            | "停下来"
            | "别动"
            | "别点了"
            | "算了"
            | "取消"
            | "暂停"
            | "不要了"
            // Spanish
            | "para"
            | "detente"
            | "alto"
            | "cancela"
            | "cancelar"
            // French
            | "arrête"
            | "arrete"
            | "arrêtez"
            | "arretez"
            | "annule"
            | "annuler"
            // German
            | "stopp"
            | "halt an"
            | "abbrechen"
            | "hör auf"
            | "hoer auf"
            // Japanese
            | "止めて"
            | "やめて"
            | "ストップ"
            | "中止"
            | "キャンセル"
            // Korean
            | "멈춰"
            | "그만"
            | "중지"
            | "취소"
            // Portuguese
            | "pare"
            | "parar"
            // Italian
            | "ferma"
            | "fermati"
            | "basta"
            | "annulla"
            // Russian
            | "стоп"
            | "стой"
            | "остановись"
            | "отмена"
            // Arabic
            | "توقف"
            | "قف"
            | "إلغاء"
            | "الغاء"
    )
}

// ============================================================================
// Freefall-Exact EnergyVad + 3-Level Hysteresis EarlyTrigger
// ============================================================================

#[derive(Clone, Debug)]
pub enum VadEvent {
    /// Speech onset detected; carries the complete 300 ms pre-roll + onset PCM!
    Start { #[allow(dead_code)] pre_roll: Vec<i16> },
    /// 250 ms mid-utterance pause — launch speculative early STT now.
    Early { pcm: Vec<i16> },
    /// Soft sound arrived after an early trigger — discard stale early STT.
    EarlyInvalidated,
    /// Utterance finished cleanly after hangover / max duration.
    End { pcm: Vec<i16> },
    /// Steady fan/AC hum escaped: noise floor raised and noise discarded (NOT sent to STT!).
    NoiseEscaped,
}

pub struct EnergyVad {
    sample_rate: u32,
    min_db: f64,
    margin_db: f64,
    after_min_db: f64,
    after_margin_db: f64,
    start_samples: usize,
    early_pause_samples: usize,
    hangover_samples: usize,
    max_utterance_samples: usize,
    noise_escape_samples: usize,
    noise_escape_db: f64,
    noise_steady_db: f64,

    noise_db: f64,
    pre_roll: VecDeque<Vec<i16>>,
    pre_roll_max_chunks: usize,
    speaking: bool,
    voiced_run: usize,
    silent_run: usize,
    utterance: Vec<i16>,
    peak_db: f64,
    steady_samples: usize,
    steady_lo: f64,
    steady_hi: f64,
    early_fired: bool,
}

impl EnergyVad {
    pub fn new(sample_rate: u32) -> Self {
        let ms = |m: usize| (sample_rate as usize * m) / 1000;
        Self {
            sample_rate,
            min_db: -45.0,
            margin_db: 12.0,
            after_min_db: SILENCE_DBFS + 3.0, // -52 dBFS (Freefall early.py)
            after_margin_db: 6.0,
            start_samples: ms(90),
            early_pause_samples: ms(250),
            hangover_samples: ms(500),
            max_utterance_samples: ms(20_000),
            noise_escape_samples: ms(750),
            noise_escape_db: 10.0,
            noise_steady_db: 6.0,
            noise_db: -60.0,
            pre_roll: VecDeque::with_capacity(10),
            pre_roll_max_chunks: 8, // 8 * 40ms = 320ms pre-roll
            speaking: false,
            voiced_run: 0,
            silent_run: 0,
            utterance: Vec::new(),
            peak_db: -96.0,
            steady_samples: 0,
            steady_lo: 0.0,
            steady_hi: 0.0,
            early_fired: false,
        }
    }

    #[allow(dead_code)]
    pub fn is_speaking(&self) -> bool {
        self.speaking
    }

    #[allow(dead_code)]
    pub fn noise_db(&self) -> f64 {
        self.noise_db
    }

    pub fn reset(&mut self) {
        self.speaking = false;
        self.voiced_run = 0;
        self.silent_run = 0;
        self.utterance.clear();
        self.peak_db = -96.0;
        self.steady_samples = 0;
        self.early_fired = false;
        self.pre_roll.clear();
    }

    pub fn feed(&mut self, chunk: &[i16]) -> Vec<VadEvent> {
        let mut events = Vec::new();
        if chunk.is_empty() {
            return events;
        }
        let db = pcm_dbfs(chunk);
        let voice_thresh = self.min_db.max(self.noise_db + self.margin_db);
        let sound_thresh = self.after_min_db.max(self.noise_db + self.after_margin_db);
        let is_voice = db > voice_thresh;
        let is_sound = db > sound_thresh;

        if !self.speaking {
            // Maintain 320 ms pre-roll ring so initial plosives are NEVER clipped.
            if self.pre_roll.len() >= self.pre_roll_max_chunks {
                self.pre_roll.pop_front();
            }
            self.pre_roll.push_back(chunk.to_vec());

            if is_voice {
                self.voiced_run += chunk.len();
                if self.voiced_run >= self.start_samples {
                    self.speaking = true;
                    self.silent_run = 0;
                    self.early_fired = false;
                    self.peak_db = db;
                    self.steady_samples = 0;
                    self.utterance.clear();
                    for c in &self.pre_roll {
                        self.utterance.extend_from_slice(c);
                    }
                    let pre = self.utterance.clone();
                    events.push(VadEvent::Start { pre_roll: pre });
                }
            } else {
                self.voiced_run = 0;
                // Adapt ambient noise floor while inactive & unvoiced.
                self.noise_db = (0.95 * self.noise_db + 0.05 * db).clamp(-72.0, -30.0);
            }
            return events;
        }

        // Currently inside an utterance
        self.utterance.extend_from_slice(chunk);

        if is_voice {
            if db > self.peak_db {
                self.peak_db = db;
            }
            self.silent_run = 0;
            if self.early_fired {
                self.early_fired = false;
                events.push(VadEvent::EarlyInvalidated);
            }
            // Fan/hum noise escape check (Freefall vad.py:97-133)
            if self.peak_db - db >= self.noise_escape_db {
                if self.steady_samples == 0 {
                    self.steady_lo = db;
                    self.steady_hi = db;
                    self.steady_samples = chunk.len();
                } else {
                    let lo = self.steady_lo.min(db);
                    let hi = self.steady_hi.max(db);
                    if hi - lo <= self.noise_steady_db {
                        self.steady_lo = lo;
                        self.steady_hi = hi;
                        self.steady_samples += chunk.len();
                    } else {
                        self.steady_lo = db;
                        self.steady_hi = db;
                        self.steady_samples = chunk.len();
                    }
                }
                if self.steady_samples >= self.noise_escape_samples {
                    // Fan/hum detected! Raise noise floor so it cannot re-trigger,
                    // trim the steady noise tail, and either end cleanly (if real speech
                    // preceded the fan) or discard pure noise!
                    self.noise_db = self.noise_db.max(self.steady_hi).min(-28.0);
                    let keep_len = self.utterance.len().saturating_sub(self.steady_samples);
                    let trimmed = self.utterance[..keep_len].to_vec();
                    self.reset();
                    if keep_len >= self.start_samples && heard_speech(&trimmed, self.sample_rate) {
                        events.push(VadEvent::End { pcm: trimmed });
                    } else {
                        events.push(VadEvent::NoiseEscaped);
                    }
                    return events;
                }
            } else {
                self.steady_samples = 0;
            }
        } else {
            // Unvoiced frame: ALWAYS reset steady fan tracker (fixes frontend vad.ts bug!)
            self.steady_samples = 0;
            if is_sound && self.early_fired {
                // Soft trailing word below full voice threshold still invalidates early STT!
                self.early_fired = false;
                events.push(VadEvent::EarlyInvalidated);
            }
            if !is_sound {
                self.silent_run += chunk.len();
            } else {
                // Soft trailing sound extends pause gently
                self.silent_run += chunk.len() / 2;
            }
            if !self.early_fired && self.silent_run >= self.early_pause_samples {
                self.early_fired = true;
                events.push(VadEvent::Early { pcm: self.utterance.clone() });
            }
            if self.silent_run >= self.hangover_samples {
                let pcm = std::mem::take(&mut self.utterance);
                self.reset();
                events.push(VadEvent::End { pcm });
                return events;
            }
        }

        if self.utterance.len() >= self.max_utterance_samples {
            let pcm = std::mem::take(&mut self.utterance);
            self.reset();
            events.push(VadEvent::End { pcm });
        }

        events
    }
}

/// 2.0 s warning + 12.0 s auto-stop microphone audio arrival watchdog (Freefall `MicrophoneAudioWatch`).
#[derive(Default)]
pub struct MicStallWatch {
    started_at: Option<Instant>,
    last_pcm: Option<Instant>,
    warned: bool,
    recovered_pending: bool,
}

impl MicStallWatch {
    pub const TIMEOUT: Duration = Duration::from_secs(2);
    pub const AUTO_STOP_TIMEOUT: Duration = Duration::from_secs(12);

    pub fn start(&mut self) {
        self.started_at = Some(Instant::now());
        self.last_pcm = None;
        self.warned = false;
        self.recovered_pending = false;
    }

    pub fn stop(&mut self) {
        self.started_at = None;
        self.last_pcm = None;
        self.warned = false;
        self.recovered_pending = false;
    }

    pub fn on_pcm(&mut self) -> bool {
        if self.started_at.is_none() {
            return false;
        }
        self.last_pcm = Some(Instant::now());
        let recovered = self.warned;
        if recovered {
            self.recovered_pending = true;
        }
        self.warned = false;
        recovered
    }

    pub fn take_recovered(&mut self) -> bool {
        let r = self.recovered_pending;
        self.recovered_pending = false;
        r
    }

    pub fn check_stalled(&mut self) -> bool {
        let Some(start) = self.started_at else { return false };
        if self.warned {
            return false;
        }
        let ref_t = self.last_pcm.unwrap_or(start);
        if ref_t.elapsed() >= Self::TIMEOUT {
            self.warned = true;
            return true;
        }
        false
    }

    /// Returns `true` when mic has delivered zero PCM for `>= 12s` (Freefall auto-stop threshold).
    pub fn check_auto_stop(&self) -> bool {
        let Some(start) = self.started_at else { return false };
        let ref_t = self.last_pcm.unwrap_or(start);
        ref_t.elapsed() >= Self::AUTO_STOP_TIMEOUT
    }
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioInputDevice {
    pub id: String,
    pub name: String,
    pub is_default: bool,
}

static SELECTED_INPUT_UID: OnceLock<Mutex<Option<String>>> = OnceLock::new();

fn selected_input_slot() -> &'static Mutex<Option<String>> {
    SELECTED_INPUT_UID.get_or_init(|| Mutex::new(None))
}

pub fn set_selected_input_device(uid: Option<String>) {
    let clean = uid.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    if let Ok(mut g) = selected_input_slot().lock() {
        *g = clean;
    }
}

pub fn selected_input_device() -> Option<String> {
    selected_input_slot().lock().ok().and_then(|g| g.clone())
}

/// Shared mic stall watchdog across macOS CoreAudio and Windows winmm backends.
pub fn mic_watch() -> &'static Arc<Mutex<MicStallWatch>> {
    static WATCH: OnceLock<Arc<Mutex<MicStallWatch>>> = OnceLock::new();
    WATCH.get_or_init(|| Arc::new(Mutex::new(MicStallWatch::default())))
}

// ============================================================================
// Native macOS CoreAudio AudioQueue Input (Mic) + Output (Streaming Player)
// ============================================================================

#[cfg(target_os = "macos")]
mod macos {
    use super::*;
    use std::ffi::c_void;

    type AudioQueueRef = *mut c_void;
    type AudioQueueBufferRef = *mut AudioQueueBuffer;
    type OSStatus = i32;

    const K_AUDIO_FORMAT_LINEAR_PCM: u32 = u32::from_be_bytes(*b"lpcm");
    const K_PCM_FLAG_SIGNED_INT: u32 = 1 << 2;
    const K_PCM_FLAG_PACKED: u32 = 1 << 3;
    const NUM_INPUT_BUFFERS: usize = 6;
    const NUM_OUTPUT_BUFFERS: usize = 32;

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct AudioStreamBasicDescription {
        m_sample_rate: f64,
        m_format_id: u32,
        m_format_flags: u32,
        m_bytes_per_packet: u32,
        m_frames_per_packet: u32,
        m_bytes_per_frame: u32,
        m_channels_per_frame: u32,
        m_bits_per_channel: u32,
        m_reserved: u32,
    }

    #[repr(C)]
    struct AudioQueueBuffer {
        m_audio_data_bytes_capacity: u32,
        m_audio_data: *mut c_void,
        m_audio_data_byte_size: u32,
        m_user_data: *mut c_void,
        m_packet_description_capacity: u32,
        m_packet_descriptions: *const c_void,
        m_packet_description_count: u32,
    }

    type InputCallback = unsafe extern "C" fn(
        user_data: *mut c_void,
        aq: AudioQueueRef,
        buf: AudioQueueBufferRef,
        start_time: *const c_void,
        num_packet_descs: u32,
        packet_descs: *const c_void,
    );

    type OutputCallback = unsafe extern "C" fn(
        user_data: *mut c_void,
        aq: AudioQueueRef,
        buf: AudioQueueBufferRef,
    );

    #[link(name = "AudioToolbox", kind = "framework")]
    extern "C" {
        fn AudioQueueNewInput(
            format: *const AudioStreamBasicDescription,
            callback: InputCallback,
            user_data: *mut c_void,
            run_loop: *mut c_void,
            run_loop_mode: *const c_void,
            flags: u32,
            out_aq: *mut AudioQueueRef,
        ) -> OSStatus;
        fn AudioQueueNewOutput(
            format: *const AudioStreamBasicDescription,
            callback: OutputCallback,
            user_data: *mut c_void,
            run_loop: *mut c_void,
            run_loop_mode: *const c_void,
            flags: u32,
            out_aq: *mut AudioQueueRef,
        ) -> OSStatus;
        fn AudioQueueAllocateBuffer(
            aq: AudioQueueRef,
            buffer_byte_size: u32,
            out_buffer: *mut AudioQueueBufferRef,
        ) -> OSStatus;
        fn AudioQueueEnqueueBuffer(
            aq: AudioQueueRef,
            buffer: AudioQueueBufferRef,
            num_packet_descs: u32,
            packet_descs: *const c_void,
        ) -> OSStatus;
        fn AudioQueueStart(aq: AudioQueueRef, start_time: *const c_void) -> OSStatus;
        fn AudioQueueStop(aq: AudioQueueRef, immediate: u8) -> OSStatus;
        fn AudioQueueReset(aq: AudioQueueRef) -> OSStatus;
        fn AudioQueueDispose(aq: AudioQueueRef, immediate: u8) -> OSStatus;
        fn AudioQueueSetProperty(
            aq: AudioQueueRef,
            in_id: u32,
            in_data: *const c_void,
            in_data_size: u32,
        ) -> OSStatus;
    }

    const K_AUDIO_QUEUE_PROP_CURRENT_DEVICE: u32 = u32::from_be_bytes(*b"aqcd");
    const K_AUDIO_QUEUE_PROP_CHANNEL_ASSIGNMENTS: u32 = u32::from_be_bytes(*b"aqca");

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct AudioObjectPropertyAddress {
        m_selector: u32,
        m_scope: u32,
        m_element: u32,
    }

    #[repr(C)]
    struct AudioBuffer {
        m_number_channels: u32,
        m_data_byte_size: u32,
        m_data: *mut c_void,
    }

    #[repr(C)]
    struct AudioBufferList {
        m_number_buffers: u32,
        m_buffers: [AudioBuffer; 1],
    }

    #[link(name = "CoreAudio", kind = "framework")]
    extern "C" {
        fn AudioObjectGetPropertyDataSize(
            in_object_id: u32,
            in_address: *const AudioObjectPropertyAddress,
            in_qualifier_data_size: u32,
            in_qualifier_data: *const c_void,
            out_data_size: *mut u32,
        ) -> OSStatus;
        fn AudioObjectGetPropertyData(
            in_object_id: u32,
            in_address: *const AudioObjectPropertyAddress,
            in_qualifier_data_size: u32,
            in_qualifier_data: *const c_void,
            io_data_size: *mut u32,
            out_data: *mut c_void,
        ) -> OSStatus;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFRelease(cf: *const c_void);
        fn CFStringCreateWithBytes(
            alloc: *const c_void,
            bytes: *const u8,
            num_bytes: isize,
            encoding: u32,
            is_external: bool,
        ) -> *const c_void;
        fn CFStringGetLength(s: *const c_void) -> isize;
        fn CFStringGetMaximumSizeForEncoding(len: isize, encoding: u32) -> isize;
        fn CFStringGetCString(
            s: *const c_void,
            buf: *mut std::ffi::c_char,
            buf_size: isize,
            encoding: u32,
        ) -> bool;
    }

    unsafe fn cf_to_string(cf: *const c_void) -> Option<String> {
        if cf.is_null() {
            return None;
        }
        const UTF8: u32 = 0x0800_0100;
        let len = CFStringGetLength(cf);
        let max_sz = CFStringGetMaximumSizeForEncoding(len, UTF8) + 1;
        if max_sz <= 0 || max_sz > 4096 {
            return None;
        }
        let mut buf = vec![0u8; max_sz as usize];
        if !CFStringGetCString(cf, buf.as_mut_ptr().cast(), max_sz, UTF8) {
            return None;
        }
        let end = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
        Some(String::from_utf8_lossy(&buf[..end]).into_owned())
    }

    /// Enumerate all CoreAudio input (microphone) devices on macOS (1:1 Freefall Mic Picker!).
    pub fn list_input_devices() -> Vec<AudioInputDevice> {
        const K_AUDIO_OBJECT_SYSTEM_OBJECT: u32 = 1;
        const K_SCOPE_GLOBAL: u32 = u32::from_be_bytes(*b"glob");
        const K_SCOPE_INPUT: u32 = u32::from_be_bytes(*b"inpt");
        const K_PROP_DEVICES: u32 = u32::from_be_bytes(*b"dev#");
        const K_PROP_DEFAULT_INPUT: u32 = u32::from_be_bytes(*b"dIn ");
        const K_PROP_STREAM_CONFIG: u32 = u32::from_be_bytes(*b"slay");
        const K_PROP_DEVICE_UID: u32 = u32::from_be_bytes(*b"uid ");
        const K_PROP_NAME: u32 = u32::from_be_bytes(*b"lnam");

        unsafe {
            let mut default_id = 0u32;
            let mut def_sz = std::mem::size_of::<u32>() as u32;
            let def_addr = AudioObjectPropertyAddress {
                m_selector: K_PROP_DEFAULT_INPUT,
                m_scope: K_SCOPE_GLOBAL,
                m_element: 0,
            };
            let _ = AudioObjectGetPropertyData(
                K_AUDIO_OBJECT_SYSTEM_OBJECT,
                &def_addr,
                0,
                std::ptr::null(),
                &mut def_sz,
                (&mut default_id as *mut u32).cast(),
            );

            let dev_addr = AudioObjectPropertyAddress {
                m_selector: K_PROP_DEVICES,
                m_scope: K_SCOPE_GLOBAL,
                m_element: 0,
            };
            let mut size = 0u32;
            if AudioObjectGetPropertyDataSize(
                K_AUDIO_OBJECT_SYSTEM_OBJECT,
                &dev_addr,
                0,
                std::ptr::null(),
                &mut size,
            ) != 0
                || size == 0
            {
                return Vec::new();
            }
            let count = (size as usize) / std::mem::size_of::<u32>();
            let mut ids = vec![0u32; count];
            if AudioObjectGetPropertyData(
                K_AUDIO_OBJECT_SYSTEM_OBJECT,
                &dev_addr,
                0,
                std::ptr::null(),
                &mut size,
                ids.as_mut_ptr().cast(),
            ) != 0
            {
                return Vec::new();
            }

            let mut out = Vec::new();
            for dev_id in ids {
                // Check if device has >= 1 input channel
                let cfg_addr = AudioObjectPropertyAddress {
                    m_selector: K_PROP_STREAM_CONFIG,
                    m_scope: K_SCOPE_INPUT,
                    m_element: 0,
                };
                let mut cfg_sz = 0u32;
                if AudioObjectGetPropertyDataSize(dev_id, &cfg_addr, 0, std::ptr::null(), &mut cfg_sz)
                    != 0
                    || cfg_sz < std::mem::size_of::<u32>() as u32
                {
                    continue;
                }
                let mut cfg_buf = vec![0u8; cfg_sz as usize];
                if AudioObjectGetPropertyData(
                    dev_id,
                    &cfg_addr,
                    0,
                    std::ptr::null(),
                    &mut cfg_sz,
                    cfg_buf.as_mut_ptr().cast(),
                ) != 0
                {
                    continue;
                }
                let list = &*(cfg_buf.as_ptr().cast::<AudioBufferList>());
                let nbufs = list.m_number_buffers as usize;
                let mut in_channels = 0u32;
                let bufs_ptr = list.m_buffers.as_ptr();
                for i in 0..nbufs {
                    in_channels = in_channels.saturating_add((*bufs_ptr.add(i)).m_number_channels);
                }
                if in_channels == 0 {
                    continue;
                }

                let mut uid_cf: *const c_void = std::ptr::null();
                let mut uid_sz = std::mem::size_of::<*const c_void>() as u32;
                let uid_addr = AudioObjectPropertyAddress {
                    m_selector: K_PROP_DEVICE_UID,
                    m_scope: K_SCOPE_GLOBAL,
                    m_element: 0,
                };
                let uid = if AudioObjectGetPropertyData(
                    dev_id,
                    &uid_addr,
                    0,
                    std::ptr::null(),
                    &mut uid_sz,
                    (&mut uid_cf as *mut *const c_void).cast(),
                ) == 0
                    && !uid_cf.is_null()
                {
                    let s = cf_to_string(uid_cf);
                    CFRelease(uid_cf);
                    s
                } else {
                    None
                };
                let Some(uid) = uid else { continue };

                let mut name_cf: *const c_void = std::ptr::null();
                let mut name_sz = std::mem::size_of::<*const c_void>() as u32;
                let name_addr = AudioObjectPropertyAddress {
                    m_selector: K_PROP_NAME,
                    m_scope: K_SCOPE_GLOBAL,
                    m_element: 0,
                };
                let name = if AudioObjectGetPropertyData(
                    dev_id,
                    &name_addr,
                    0,
                    std::ptr::null(),
                    &mut name_sz,
                    (&mut name_cf as *mut *const c_void).cast(),
                ) == 0
                    && !name_cf.is_null()
                {
                    let s = cf_to_string(name_cf);
                    CFRelease(name_cf);
                    s
                } else {
                    None
                }
                .unwrap_or_else(|| uid.clone());

                out.push(AudioInputDevice {
                    id: uid,
                    name,
                    is_default: dev_id == default_id,
                });
            }
            out
        }
    }

    fn pcm24k_asbd() -> AudioStreamBasicDescription {
        AudioStreamBasicDescription {
            m_sample_rate: f64::from(WIRE_SAMPLE_RATE),
            m_format_id: K_AUDIO_FORMAT_LINEAR_PCM,
            m_format_flags: K_PCM_FLAG_SIGNED_INT | K_PCM_FLAG_PACKED,
            m_bytes_per_packet: 2,
            m_frames_per_packet: 1,
            m_bytes_per_frame: 2,
            m_channels_per_frame: 1,
            m_bits_per_channel: 16,
            m_reserved: 0,
        }
    }

    // -------------------------------------------------------------------------
    // Native Mic Streamer (24 kHz mono PCM16LE, 40 ms chunks)
    // -------------------------------------------------------------------------

    type ChunkHandler = Arc<dyn Fn(&[i16], f64) + Send + Sync>;

    struct MicCallbackCtx {
        running: Arc<AtomicBool>,
        generation: u64,
        handler: ChunkHandler,
        watch: Arc<Mutex<MicStallWatch>>,
    }

    unsafe extern "C" fn input_cb(
        user_data: *mut c_void,
        aq: AudioQueueRef,
        buf: AudioQueueBufferRef,
        _start_time: *const c_void,
        _num_packet_descs: u32,
        _packet_descs: *const c_void,
    ) {
        if user_data.is_null() || buf.is_null() {
            return;
        }
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let ctx = &*(user_data as *const MicCallbackCtx);
            if !ctx.running.load(Ordering::Acquire) || MIC_GEN.load(Ordering::Acquire) != ctx.generation {
                return;
            }
            let b = &*buf;
            let nbytes = b.m_audio_data_byte_size as usize;
            if nbytes >= 2 && !b.m_audio_data.is_null() {
                let raw = std::slice::from_raw_parts(b.m_audio_data as *const u8, nbytes);
                let samples = le_bytes_to_samples(raw);
                let lv = visual_level(&samples);
                if let Ok(mut w) = ctx.watch.lock() {
                    w.on_pcm();
                }
                (ctx.handler)(&samples, lv);
            }
            if ctx.running.load(Ordering::Acquire) {
                let _ = AudioQueueEnqueueBuffer(aq, buf, 0, std::ptr::null());
            }
        }));
    }

    struct ActiveMic {
        queue: AudioQueueRef,
        running: Arc<AtomicBool>,
        ctx_ptr: *mut MicCallbackCtx,
    }

    // SAFETY: guarded by `MIC_SLOT` mutex.
    unsafe impl Send for ActiveMic {}

    impl ActiveMic {
        fn stop_and_dispose(&mut self) {
            if !self.queue.is_null() {
                unsafe {
                    // Synchronous flush of the in-flight buffer before stopping so the
                    // final syllable on PTT release is never clipped!
                    let _ = AudioQueueStop(self.queue, 0);
                }
            }
            self.running.store(false, Ordering::Release);
            if !self.queue.is_null() {
                unsafe {
                    let _ = AudioQueueDispose(self.queue, 1);
                }
                self.queue = std::ptr::null_mut();
            }
            if !self.ctx_ptr.is_null() {
                unsafe {
                    drop(Box::from_raw(self.ctx_ptr));
                }
                self.ctx_ptr = std::ptr::null_mut();
            }
        }
    }

    impl Drop for ActiveMic {
        fn drop(&mut self) {
            self.stop_and_dispose();
        }
    }

    static MIC_SLOT: OnceLock<Mutex<Option<ActiveMic>>> = OnceLock::new();
    static MIC_GEN: AtomicU64 = AtomicU64::new(0);

    fn mic_slot() -> &'static Mutex<Option<ActiveMic>> {
        MIC_SLOT.get_or_init(|| Mutex::new(None))
    }

    #[allow(dead_code)]
    pub fn is_mic_running() -> bool {
        mic_slot()
            .lock()
            .ok()
            .and_then(|g| g.as_ref().map(|m| m.running.load(Ordering::Acquire)))
            .unwrap_or(false)
    }

    pub fn start_mic(handler: ChunkHandler) -> Result<(), String> {
        let mut guard = mic_slot().lock().map_err(|_| "mic lock poisoned".to_string())?;
        if let Some(mut old) = guard.take() {
            old.stop_and_dispose();
        }
        let gen = MIC_GEN.fetch_add(1, Ordering::AcqRel) + 1;
        let running = Arc::new(AtomicBool::new(true));
        if let Ok(mut w) = mic_watch().lock() {
            w.start();
        }
        let ctx = Box::new(MicCallbackCtx {
            running: running.clone(),
            generation: gen,
            handler,
            watch: mic_watch().clone(),
        });
        let ctx_ptr = Box::into_raw(ctx);

        let asbd = pcm24k_asbd();
        let mut queue: AudioQueueRef = std::ptr::null_mut();
        let status = unsafe {
            AudioQueueNewInput(
                &asbd,
                input_cb,
                ctx_ptr.cast(),
                std::ptr::null_mut(),
                std::ptr::null(),
                0,
                &mut queue,
            )
        };
        if status != 0 || queue.is_null() {
            unsafe { drop(Box::from_raw(ctx_ptr)) };
            return Err(format!("无法打开 macOS 麦克风 (CoreAudio OSStatus={status})，请检查麦克风权限"));
        }

        // Apply selected input device UID if configured (Freefall Audio.swift device picker!)
        if let Some(uid) = selected_input_device() {
            unsafe {
                const UTF8: u32 = 0x0800_0100;
                let uid_cf = CFStringCreateWithBytes(
                    std::ptr::null(),
                    uid.as_ptr(),
                    uid.len() as isize,
                    UTF8,
                    false,
                );
                if !uid_cf.is_null() {
                    let _ = AudioQueueSetProperty(
                        queue,
                        K_AUDIO_QUEUE_PROP_CURRENT_DEVICE,
                        (&uid_cf as *const *const c_void).cast(),
                        std::mem::size_of::<*const c_void>() as u32,
                    );
                    // Discrete multi-channel interface channel 0 mapping (`Audio.swift`: channelMap = [0])
                    #[repr(C)]
                    struct AudioQueueChannelAssignment {
                        m_device_uid: *const c_void,
                        m_channel_number: u32,
                    }
                    let assign = AudioQueueChannelAssignment {
                        m_device_uid: uid_cf,
                        m_channel_number: 1,
                    };
                    let _ = AudioQueueSetProperty(
                        queue,
                        K_AUDIO_QUEUE_PROP_CHANNEL_ASSIGNMENTS,
                        (&assign as *const AudioQueueChannelAssignment).cast(),
                        std::mem::size_of::<AudioQueueChannelAssignment>() as u32,
                    );
                    CFRelease(uid_cf);
                }
            }
        }

        for _ in 0..NUM_INPUT_BUFFERS {
            let mut buf: AudioQueueBufferRef = std::ptr::null_mut();
            let s1 = unsafe { AudioQueueAllocateBuffer(queue, CHUNK_BYTES as u32, &mut buf) };
            if s1 != 0 || buf.is_null() {
                unsafe {
                    let _ = AudioQueueDispose(queue, 1);
                    drop(Box::from_raw(ctx_ptr));
                }
                return Err(format!("分配音频缓冲区失败 (OSStatus={s1})"));
            }
            let s2 = unsafe { AudioQueueEnqueueBuffer(queue, buf, 0, std::ptr::null()) };
            if s2 != 0 {
                unsafe {
                    let _ = AudioQueueDispose(queue, 1);
                    drop(Box::from_raw(ctx_ptr));
                }
                return Err(format!("入队音频缓冲区失败 (OSStatus={s2})"));
            }
        }

        let start_status = unsafe { AudioQueueStart(queue, std::ptr::null()) };
        if start_status != 0 {
            unsafe {
                let _ = AudioQueueDispose(queue, 1);
                drop(Box::from_raw(ctx_ptr));
            }
            return Err(format!("启动麦克风失败 (OSStatus={start_status})"));
        }

        *guard = Some(ActiveMic {
            queue,
            running,
            ctx_ptr,
        });
        Ok(())
    }

    pub fn stop_mic() {
        MIC_GEN.fetch_add(1, Ordering::AcqRel);
        if let Ok(mut w) = mic_watch().lock() {
            w.stop();
        }
        if let Ok(mut guard) = mic_slot().lock() {
            if let Some(mut cur) = guard.take() {
                cur.stop_and_dispose();
            }
        }
    }

    // -------------------------------------------------------------------------
    // Native Streaming 24 kHz PCM VoicePlayer (instant flush on barge-in!)
    // -------------------------------------------------------------------------

    struct PlayerPool {
        free_bufs: Mutex<Vec<AudioQueueBufferRef>>,
    }

    // SAFETY: raw AudioQueueBuffer pointers are owned by the AudioQueue and recycled under mutex.
    unsafe impl Send for PlayerPool {}
    unsafe impl Sync for PlayerPool {}

    unsafe extern "C" fn output_cb(
        user_data: *mut c_void,
        _aq: AudioQueueRef,
        buf: AudioQueueBufferRef,
    ) {
        if user_data.is_null() || buf.is_null() {
            return;
        }
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let pool = &*(user_data as *const PlayerPool);
            if let Ok(mut free) = pool.free_bufs.lock() {
                free.push(buf);
            }
        }));
    }

    struct ActivePlayer {
        queue: AudioQueueRef,
        pool_ptr: *const PlayerPool,
        playing_until: Option<Instant>,
    }

    // SAFETY: guarded by `PLAYER_SLOT` mutex.
    unsafe impl Send for ActivePlayer {}

    static PLAYER_SLOT: OnceLock<Mutex<Option<ActivePlayer>>> = OnceLock::new();

    fn player_slot() -> &'static Mutex<Option<ActivePlayer>> {
        PLAYER_SLOT.get_or_init(|| Mutex::new(None))
    }

    fn ensure_player(guard: &mut Option<ActivePlayer>) -> Result<&mut ActivePlayer, String> {
        if guard.is_none() {
            let pool = Box::new(PlayerPool {
                free_bufs: Mutex::new(Vec::with_capacity(NUM_OUTPUT_BUFFERS)),
            });
            let pool_ptr = Box::into_raw(pool);
            let asbd = pcm24k_asbd();
            let mut queue: AudioQueueRef = std::ptr::null_mut();
            let status = unsafe {
                AudioQueueNewOutput(
                    &asbd,
                    output_cb,
                    pool_ptr.cast(),
                    std::ptr::null_mut(),
                    std::ptr::null(),
                    0,
                    &mut queue,
                )
            };
            if status != 0 || queue.is_null() {
                unsafe { drop(Box::from_raw(pool_ptr)) };
                return Err(format!("无法初始化 CoreAudio 播放器 (OSStatus={status})"));
            }
            for _ in 0..NUM_OUTPUT_BUFFERS {
                let mut buf: AudioQueueBufferRef = std::ptr::null_mut();
                let s = unsafe { AudioQueueAllocateBuffer(queue, 19_200, &mut buf) }; // 400ms max chunk
                if s == 0 && !buf.is_null() {
                    if let Ok(mut free) = unsafe { &*pool_ptr }.free_bufs.lock() {
                        free.push(buf);
                    }
                }
            }
            let _ = unsafe { AudioQueueStart(queue, std::ptr::null()) };
            *guard = Some(ActivePlayer {
                queue,
                pool_ptr,
                playing_until: None,
            });
        }
        Ok(guard.as_mut().unwrap())
    }

    /// Stream raw 24 kHz mono PCM16LE bytes straight to CoreAudio speakers.
    pub fn play_pcm24k(pcm_le_bytes: &[u8]) -> Result<(), String> {
        if pcm_le_bytes.len() < 2 {
            return Ok(());
        }
        let mut guard = player_slot().lock().map_err(|_| "player lock poisoned".to_string())?;
        let player = ensure_player(&mut guard)?;
        let pool = unsafe { &*player.pool_ptr };
        for chunk in pcm_le_bytes.chunks(19_200) {
            let buf = {
                let mut popped = pool.free_bufs.lock().ok().and_then(|mut f| f.pop());
                if popped.is_none() {
                    // Allocate dynamically if a long burst saturates the initial pool
                    let mut extra: AudioQueueBufferRef = std::ptr::null_mut();
                    let s = unsafe { AudioQueueAllocateBuffer(player.queue, 19_200, &mut extra) };
                    if s == 0 && !extra.is_null() {
                        popped = Some(extra);
                    }
                }
                popped
            };
            let Some(buf) = buf else { continue };
            unsafe {
                let b = &mut *buf;
                let copy_len = chunk.len().min(b.m_audio_data_bytes_capacity as usize);
                std::ptr::copy_nonoverlapping(chunk.as_ptr(), b.m_audio_data as *mut u8, copy_len);
                b.m_audio_data_byte_size = copy_len as u32;
                let _ = AudioQueueEnqueueBuffer(player.queue, buf, 0, std::ptr::null());
            }
        }
        let dur_secs = (pcm_le_bytes.len() as f64) / 2.0 / f64::from(WIRE_SAMPLE_RATE);
        let now = Instant::now();
        let base = player.playing_until.filter(|&u| u > now).unwrap_or(now);
        player.playing_until = Some(base + Duration::from_secs_f64(dur_secs));
        Ok(())
    }

    /// Immediately flush all queued voice audio (<10 ms barge-in silence!).
    pub fn flush_player() {
        if let Ok(mut guard) = player_slot().lock() {
            if let Some(player) = guard.as_mut() {
                unsafe {
                    let _ = AudioQueueReset(player.queue);
                    let _ = AudioQueueStart(player.queue, std::ptr::null());
                }
                player.playing_until = None;
            }
        }
    }

    /// True if agent voice is currently playing (plus optional slack).
    pub fn is_player_playing(slack: Duration) -> bool {
        player_slot()
            .lock()
            .ok()
            .and_then(|g| {
                g.as_ref()
                    .and_then(|p| p.playing_until)
                    .map(|until| Instant::now() < until + slack)
            })
            .unwrap_or(false)
    }

    pub fn shutdown_audio() {
        stop_mic();
        if let Ok(mut guard) = player_slot().lock() {
            if let Some(player) = guard.take() {
                unsafe {
                    let _ = AudioQueueStop(player.queue, 1);
                    let _ = AudioQueueDispose(player.queue, 1);
                    drop(Box::from_raw(player.pool_ptr.cast_mut()));
                }
            }
        }
    }
}

#[cfg(target_os = "macos")]
pub use macos::{
    flush_player, is_player_playing, list_input_devices, play_pcm24k, shutdown_audio, start_mic,
    stop_mic,
};

#[cfg(target_os = "windows")]
#[allow(clashing_extern_declarations, clippy::upper_case_acronyms, clippy::type_complexity)]
mod win32 {
    use super::*;
    use std::ffi::c_void;
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use std::sync::mpsc;

    const WAVE_MAPPER: u32 = 0xFFFF_FFFF;
    const WAVE_FORMAT_PCM: u16 = 1;
    const CALLBACK_EVENT: u32 = 0x0005_0000;
    const WHDR_DONE: u32 = 0x0000_0001;
    const WAIT_OBJECT_0: u32 = 0;

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct WAVEFORMATEX {
        w_format_tag: u16,
        n_channels: u16,
        n_samples_per_sec: u32,
        n_avg_bytes_per_sec: u32,
        n_block_align: u16,
        w_bits_per_sample: u16,
        cb_size: u16,
    }

    #[repr(C)]
    struct WAVEHDR {
        lp_data: *mut u8,
        dw_buffer_length: u32,
        dw_bytes_recorded: u32,
        dw_user: usize,
        dw_flags: u32,
        dw_loops: u32,
        lp_next: *mut WAVEHDR,
        reserved: usize,
    }

    #[link(name = "winmm")]
    extern "system" {
        fn waveInOpen(
            phwi: *mut *mut c_void,
            u_device_id: u32,
            pwfx: *const WAVEFORMATEX,
            dw_callback: usize,
            dw_instance: usize,
            fdw_open: u32,
        ) -> u32;
        fn waveInPrepareHeader(hwi: *mut c_void, pwh: *mut WAVEHDR, cbwh: u32) -> u32;
        fn waveInUnprepareHeader(hwi: *mut c_void, pwh: *mut WAVEHDR, cbwh: u32) -> u32;
        fn waveInAddBuffer(hwi: *mut c_void, pwh: *mut WAVEHDR, cbwh: u32) -> u32;
        fn waveInStart(hwi: *mut c_void) -> u32;
        fn waveInReset(hwi: *mut c_void) -> u32;
        fn waveInClose(hwi: *mut c_void) -> u32;

        fn waveOutOpen(
            phwo: *mut *mut c_void,
            u_device_id: u32,
            pwfx: *const WAVEFORMATEX,
            dw_callback: usize,
            dw_instance: usize,
            fdw_open: u32,
        ) -> u32;
        fn waveOutPrepareHeader(hwo: *mut c_void, pwh: *mut WAVEHDR, cbwh: u32) -> u32;
        fn waveOutUnprepareHeader(hwo: *mut c_void, pwh: *mut WAVEHDR, cbwh: u32) -> u32;
        fn waveOutWrite(hwo: *mut c_void, pwh: *mut WAVEHDR, cbwh: u32) -> u32;
        fn waveOutReset(hwo: *mut c_void) -> u32;
        fn waveOutClose(hwo: *mut c_void) -> u32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateEventW(
            lp_sec: *mut c_void,
            b_manual_reset: i32,
            b_initial_state: i32,
            lp_name: *const u16,
        ) -> *mut c_void;
        fn SetEvent(h_event: *mut c_void) -> i32;
        fn WaitForSingleObject(h_handle: *mut c_void, dw_milliseconds: u32) -> u32;
        fn CloseHandle(h_object: *mut c_void) -> i32;
    }

    fn pcm24k_format() -> WAVEFORMATEX {
        WAVEFORMATEX {
            w_format_tag: WAVE_FORMAT_PCM,
            n_channels: 1,
            n_samples_per_sec: WIRE_SAMPLE_RATE,
            n_avg_bytes_per_sec: WIRE_SAMPLE_RATE * 2,
            n_block_align: 2,
            w_bits_per_sample: 16,
            cb_size: 0,
        }
    }

    static MIC_RUNNING: AtomicBool = AtomicBool::new(false);
    static MIC_GEN: AtomicU64 = AtomicU64::new(0);
    static MIC_EVENT_PTR: AtomicU64 = AtomicU64::new(0);

    pub fn start_mic(handler: Arc<dyn Fn(&[i16], f64) + Send + Sync>) -> Result<(), String> {
        stop_mic();
        let my_gen = MIC_GEN.fetch_add(1, Ordering::AcqRel) + 1;
        MIC_RUNNING.store(true, Ordering::Release);
        if let Ok(mut w) = mic_watch().lock() {
            w.start();
        }
        let (ready_tx, ready_rx) = mpsc::channel::<Result<(), String>>();
        std::thread::Builder::new()
            .name("orbit-winmm-mic".into())
            .spawn(move || {
                unsafe {
                    let ev = CreateEventW(std::ptr::null_mut(), 0, 0, std::ptr::null());
                    if ev.is_null() {
                        let _ = ready_tx.send(Err("CreateEventW 失败".into()));
                        MIC_RUNNING.store(false, Ordering::Release);
                        return;
                    }
                    MIC_EVENT_PTR.store(ev as usize as u64, Ordering::Release);

                    let fmt = pcm24k_format();
                    let mut hwi: *mut c_void = std::ptr::null_mut();
                    let rc = waveInOpen(
                        &mut hwi,
                        WAVE_MAPPER,
                        &fmt,
                        ev as usize,
                        0,
                        CALLBACK_EVENT,
                    );
                    if rc != 0 || hwi.is_null() {
                        MIC_EVENT_PTR.store(0, Ordering::Release);
                        CloseHandle(ev);
                        MIC_RUNNING.store(false, Ordering::Release);
                        let _ = ready_tx.send(Err(format!("Windows 麦克风打开失败 (winmm error {rc})")));
                        return;
                    }

                    const NBUFS: usize = 4;
                    let mut raw_bufs: Vec<Vec<u8>> = (0..NBUFS).map(|_| vec![0u8; CHUNK_BYTES]).collect();
                    let mut hdrs: Vec<WAVEHDR> = raw_bufs
                        .iter_mut()
                        .map(|b| WAVEHDR {
                            lp_data: b.as_mut_ptr(),
                            dw_buffer_length: CHUNK_BYTES as u32,
                            dw_bytes_recorded: 0,
                            dw_user: 0,
                            dw_flags: 0,
                            dw_loops: 0,
                            lp_next: std::ptr::null_mut(),
                            reserved: 0,
                        })
                        .collect();

                    for hdr in &mut hdrs {
                        let _ = waveInPrepareHeader(hwi, hdr, std::mem::size_of::<WAVEHDR>() as u32);
                        let _ = waveInAddBuffer(hwi, hdr, std::mem::size_of::<WAVEHDR>() as u32);
                    }
                    let rc_start = waveInStart(hwi);
                    if rc_start != 0 {
                        let _ = waveInReset(hwi);
                        for hdr in &mut hdrs {
                            let _ = waveInUnprepareHeader(hwi, hdr, std::mem::size_of::<WAVEHDR>() as u32);
                        }
                        let _ = waveInClose(hwi);
                        MIC_EVENT_PTR.store(0, Ordering::Release);
                        CloseHandle(ev);
                        MIC_RUNNING.store(false, Ordering::Release);
                        let _ = ready_tx.send(Err(format!("Windows 麦克风启动失败 (error {rc_start})")));
                        return;
                    }
                    let _ = ready_tx.send(Ok(()));

                    while MIC_RUNNING.load(Ordering::Acquire) && MIC_GEN.load(Ordering::Acquire) == my_gen {
                        let wres = WaitForSingleObject(ev, 80);
                        if wres == WAIT_OBJECT_0 {
                            for hdr in &mut hdrs {
                                if (hdr.dw_flags & WHDR_DONE) != 0 {
                                    let n = (hdr.dw_bytes_recorded as usize).min(CHUNK_BYTES);
                                    if n >= 2 {
                                        let bytes = std::slice::from_raw_parts(hdr.lp_data, n);
                                        let samples = le_bytes_to_samples(bytes);
                                        let level = visual_level(&samples);
                                        if let Ok(mut watch) = mic_watch().lock() {
                                            watch.on_pcm();
                                        }
                                        handler(&samples, level);
                                    }
                                    if MIC_RUNNING.load(Ordering::Acquire)
                                        && MIC_GEN.load(Ordering::Acquire) == my_gen
                                    {
                                        hdr.dw_bytes_recorded = 0;
                                        hdr.dw_flags &= !WHDR_DONE;
                                        let _ = waveInAddBuffer(hwi, hdr, std::mem::size_of::<WAVEHDR>() as u32);
                                    }
                                }
                            }
                        }
                    }

                    let _ = waveInReset(hwi);
                    for hdr in &mut hdrs {
                        let _ = waveInUnprepareHeader(hwi, hdr, std::mem::size_of::<WAVEHDR>() as u32);
                    }
                    let _ = waveInClose(hwi);
                    MIC_EVENT_PTR.store(0, Ordering::Release);
                    CloseHandle(ev);
                }
            })
            .map_err(|e| format!("启动 Windows 音频采集线程失败：{e}"))?;

        ready_rx
            .recv_timeout(Duration::from_secs(3))
            .map_err(|_| "Windows 麦克风初始化超时".to_string())?
    }

    pub fn stop_mic() {
        MIC_RUNNING.store(false, Ordering::Release);
        MIC_GEN.fetch_add(1, Ordering::AcqRel);
        let ev = MIC_EVENT_PTR.load(Ordering::Acquire) as usize as *mut c_void;
        if !ev.is_null() {
            unsafe {
                SetEvent(ev);
            }
        }
        if let Ok(mut w) = mic_watch().lock() {
            w.stop();
        }
    }

    enum PlayCmd {
        Pcm(Vec<u8>, u64),
        Flush,
        Shutdown,
    }

    struct PlayHandle {
        tx: mpsc::Sender<PlayCmd>,
    }

    static PLAY_GEN: AtomicU64 = AtomicU64::new(1);
    static PLAY_END_MS: AtomicU64 = AtomicU64::new(0);
    static PLAY_HWO_PTR: AtomicU64 = AtomicU64::new(0);
    static PLAYER: OnceLock<Mutex<Option<PlayHandle>>> = OnceLock::new();

    fn play_clock_ms() -> u64 {
        static START: OnceLock<Instant> = OnceLock::new();
        START.get_or_init(Instant::now).elapsed().as_millis() as u64
    }

    fn ensure_player() -> Result<mpsc::Sender<PlayCmd>, String> {
        let cell = PLAYER.get_or_init(|| Mutex::new(None));
        let mut guard = cell.lock().map_err(|_| "player lock poisoned".to_string())?;
        if let Some(h) = guard.as_ref() {
            return Ok(h.tx.clone());
        }
        let (tx, rx) = mpsc::channel::<PlayCmd>();
        std::thread::Builder::new()
            .name("orbit-winmm-play".into())
            .spawn(move || {
                unsafe {
                    let ev = CreateEventW(std::ptr::null_mut(), 0, 0, std::ptr::null());
                    let fmt = pcm24k_format();
                    let mut hwo: *mut c_void = std::ptr::null_mut();
                    let rc = waveOutOpen(&mut hwo, WAVE_MAPPER, &fmt, ev as usize, 0, CALLBACK_EVENT);
                    if rc != 0 || hwo.is_null() {
                        if !ev.is_null() {
                            CloseHandle(ev);
                        }
                        return;
                    }
                    PLAY_HWO_PTR.store(hwo as usize as u64, Ordering::Release);
                    let mut inflight: Vec<(Box<WAVEHDR>, Vec<u8>)> = Vec::new();

                    let reclaim = |hwo: *mut c_void, list: &mut Vec<(Box<WAVEHDR>, Vec<u8>)>| {
                        list.retain_mut(|(hdr, _buf)| {
                            if (hdr.dw_flags & WHDR_DONE) != 0 {
                                let _ = waveOutUnprepareHeader(
                                    hwo,
                                    hdr.as_mut(),
                                    std::mem::size_of::<WAVEHDR>() as u32,
                                );
                                false
                            } else {
                                true
                            }
                        });
                    };

                    while let Ok(cmd) = rx.recv() {
                        reclaim(hwo, &mut inflight);
                        match cmd {
                            PlayCmd::Shutdown => break,
                            PlayCmd::Flush => {
                                let _ = waveOutReset(hwo);
                                reclaim(hwo, &mut inflight);
                            }
                            PlayCmd::Pcm(mut bytes, gen) => {
                                if bytes.is_empty() || PLAY_GEN.load(Ordering::Acquire) != gen {
                                    continue;
                                }
                                let mut hdr = Box::new(WAVEHDR {
                                    lp_data: bytes.as_mut_ptr(),
                                    dw_buffer_length: bytes.len() as u32,
                                    dw_bytes_recorded: 0,
                                    dw_user: 0,
                                    dw_flags: 0,
                                    dw_loops: 0,
                                    lp_next: std::ptr::null_mut(),
                                    reserved: 0,
                                });
                                if waveOutPrepareHeader(
                                    hwo,
                                    hdr.as_mut(),
                                    std::mem::size_of::<WAVEHDR>() as u32,
                                ) == 0
                                    && waveOutWrite(
                                        hwo,
                                        hdr.as_mut(),
                                        std::mem::size_of::<WAVEHDR>() as u32,
                                    ) == 0
                                {
                                    inflight.push((hdr, bytes));
                                }
                            }
                        }
                    }

                    let _ = waveOutReset(hwo);
                    for (mut hdr, _buf) in inflight.drain(..) {
                        let _ = waveOutUnprepareHeader(
                            hwo,
                            hdr.as_mut(),
                            std::mem::size_of::<WAVEHDR>() as u32,
                        );
                    }
                    PLAY_HWO_PTR.store(0, Ordering::Release);
                    let _ = waveOutClose(hwo);
                    if !ev.is_null() {
                        CloseHandle(ev);
                    }
                }
            })
            .map_err(|e| format!("启动 Windows 播放线程失败：{e}"))?;
        *guard = Some(PlayHandle { tx: tx.clone() });
        Ok(tx)
    }

    pub fn play_pcm24k(pcm_le_bytes: &[u8]) -> Result<(), String> {
        if pcm_le_bytes.is_empty() {
            return Ok(());
        }
        let tx = ensure_player()?;
        let gen = PLAY_GEN.load(Ordering::Acquire);
        let dur_ms = ((pcm_le_bytes.len() as u64) * 1000) / (u64::from(WIRE_SAMPLE_RATE) * 2);
        let now = play_clock_ms();
        let prev = PLAY_END_MS.load(Ordering::Acquire);
        PLAY_END_MS.store(prev.max(now) + dur_ms, Ordering::Release);
        tx.send(PlayCmd::Pcm(pcm_le_bytes.to_vec(), gen))
            .map_err(|_| "Windows 音频播放线程已退出".to_string())
    }

    pub fn flush_player() {
        PLAY_GEN.fetch_add(1, Ordering::AcqRel);
        PLAY_END_MS.store(0, Ordering::Release);
        let hwo = PLAY_HWO_PTR.load(Ordering::Acquire) as usize as *mut c_void;
        if !hwo.is_null() {
            unsafe {
                let _ = waveOutReset(hwo);
            }
        }
        if let Some(cell) = PLAYER.get() {
            if let Ok(guard) = cell.lock() {
                if let Some(h) = guard.as_ref() {
                    let _ = h.tx.send(PlayCmd::Flush);
                }
            }
        }
    }

    pub fn is_player_playing(slack: Duration) -> bool {
        let end = PLAY_END_MS.load(Ordering::Acquire);
        if end == 0 {
            return false;
        }
        play_clock_ms() <= end.saturating_add(slack.as_millis() as u64)
    }

    pub fn shutdown_audio() {
        stop_mic();
        flush_player();
        if let Some(cell) = PLAYER.get() {
            if let Ok(mut guard) = cell.lock() {
                if let Some(h) = guard.take() {
                    let _ = h.tx.send(PlayCmd::Shutdown);
                }
            }
        }
    }
}

#[cfg(target_os = "windows")]
pub use win32::{
    flush_player, is_player_playing, play_pcm24k, shutdown_audio, start_mic, stop_mic,
};

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
#[allow(clippy::type_complexity)]
pub fn start_mic(_handler: Arc<dyn Fn(&[i16], f64) + Send + Sync>) -> Result<(), String> {
    Err("原生音频采集目前支持 macOS 与 Windows".into())
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
pub fn stop_mic() {}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
pub fn play_pcm24k(_pcm_le_bytes: &[u8]) -> Result<(), String> {
    Ok(())
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
pub fn flush_player() {}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
pub fn is_player_playing(_slack: Duration) -> bool {
    false
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
pub fn shutdown_audio() {}

#[cfg(not(target_os = "macos"))]
pub fn list_input_devices() -> Vec<AudioInputDevice> {
    vec![AudioInputDevice {
        id: "default".into(),
        name: "系统默认麦克风".into(),
        is_default: true,
    }]
}

#[tauri::command]
pub fn desktop_audio_list_input_devices() -> serde_json::Value {
    serde_json::json!({
        "devices": list_input_devices(),
        "selected": selected_input_device(),
    })
}

#[tauri::command]
pub fn desktop_audio_set_input_device(device_id: Option<String>) -> serde_json::Value {
    set_selected_input_device(device_id);
    serde_json::json!({
        "ok": true,
        "selected": selected_input_device(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resampler_converts_24k_to_16k_accurately() {
        let src: Vec<i16> = (0..960).map(|i| ((i as f64 * 0.1).sin() * 10000.0) as i16).collect();
        let dst = resample_pcm16(&src, 24_000, 16_000);
        assert_eq!(dst.len(), 640);
    }

    #[test]
    fn vad_preserves_preroll_fires_early_and_escapes_steady_fan_noise() {
        let mut vad = EnergyVad::new(24_000);
        let quiet = vec![10i16; CHUNK_SAMPLES];
        let loud = vec![6000i16; CHUNK_SAMPLES]; // ~ -14.7 dBFS
        let fan = vec![900i16; CHUNK_SAMPLES];   // ~ -31.2 dBFS (>= 10dB below peak)

        // Feed 4 quiet pre-roll chunks
        for _ in 0..4 {
            assert!(vad.feed(&quiet).is_empty());
        }
        // 3 loud chunks (120 ms >= 90 ms) -> Start carrying full pre-roll
        let mut started = false;
        for _ in 0..3 {
            for ev in vad.feed(&loud) {
                if let VadEvent::Start { pre_roll } = ev {
                    started = true;
                    assert!(pre_roll.len() >= CHUNK_SAMPLES * 6);
                }
            }
        }
        assert!(started);

        // 7 quiet chunks (280 ms >= 250 ms) -> Early
        let mut early = false;
        for _ in 0..7 {
            for ev in vad.feed(&quiet) {
                if matches!(ev, VadEvent::Early { .. }) {
                    early = true;
                }
            }
        }
        assert!(early);

        // 6 more quiet chunks (total 520 ms >= 500 ms) -> End
        let mut ended = false;
        for _ in 0..6 {
            for ev in vad.feed(&quiet) {
                if matches!(ev, VadEvent::End { .. }) {
                    ended = true;
                }
            }
        }
        assert!(ended);

        // Now test steady fan escape after speech: noise floor rises and does not stay stuck
        let mut vad2 = EnergyVad::new(24_000);
        for _ in 0..3 {
            let _ = vad2.feed(&loud);
        }
        assert!(vad2.is_speaking());
        let mut escaped_or_ended = false;
        for _ in 0..25 {
            for ev in vad2.feed(&fan) {
                if matches!(ev, VadEvent::End { .. } | VadEvent::NoiseEscaped) {
                    escaped_or_ended = true;
                }
            }
        }
        assert!(escaped_or_ended);
        assert!(!vad2.is_speaking());
        assert!(vad2.noise_db() > -35.0);
    }

    #[test]
    fn stop_utterance_matches_chinese_and_english_whole_phrases_only() {
        assert!(is_stop_utterance("停"));
        assert!(is_stop_utterance("停下！"));
        assert!(is_stop_utterance("Stop"));
        assert!(is_stop_utterance("please stop."));
        assert!(!is_stop_utterance("stop the timer"));
        assert!(!is_stop_utterance("帮我停止播放音乐"));
    }
}
