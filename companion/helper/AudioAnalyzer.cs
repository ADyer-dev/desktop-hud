// AudioAnalyzer: the pure half of HudHelper's loopback audio feed (issue #3). no com, no device,
// no disk: samples come in as float buffers, band levels and a beat pulse go out as a compact
// json line. AudioLoopback.cs does the wasapi capture and calls into this file; unit tests in
// tests/AudioAnalyzerTests.cs feed it synthetic signals.
//
// analysis: 2048-point hann-windowed fft every 512 samples (43 ms window, ~94 analyses/s at
// 48 khz). 16 log-spaced bands 30 hz - 16 khz, each the loudest bin in its range, in dB against
// a full-scale sine, floored at -70 dB and mapped to 0..1. envelopes attack fast (10 ms) and
// release slowly (150 ms). beats: spectral flux (sum of per-bin rises) over an adaptive threshold
// (1.5 x its ~1 s mean), with a 120 ms refractory period.
//
// privacy: samples live only in the fixed ring buffer below and are overwritten as new ones arrive.

using System;
using System.Globalization;
using System.Text;

/// <summary>Which endpoint the loopback opens: the default render device (the speakers' mix).</summary>
static class LoopbackEndpoint
{
    /// <summary>EDataFlow eRender. eCapture (1) is the microphone and is never used here.</summary>
    public const int DataFlow = 0;
    /// <summary>ERole eConsole: the device Sound settings shows as the default output.</summary>
    public const int Role = 0;
    /// <summary>AUDCLNT_STREAMFLAGS_LOOPBACK: capture what the render device plays.</summary>
    public const uint StreamFlags = 0x00020000;
}

/// <summary>One analysis result: every value is 0..1.</summary>
sealed class AudioFrame
{
    public float[] Bands; // AudioAnalyzer.BandCount values, low -> high frequency
    public float Bass, Mid, Treble, Level, Beat;
}

/// <summary>Turns mono float samples into smoothed band levels, a level and a beat pulse.</summary>
sealed class AudioAnalyzer
{
    public const int FftSize = 2048, Hop = 512, BandCount = 16;
    public const double MinHz = 30, MaxHz = 16000, FloorDb = -70;
    const double BassBelowHz = 150, TrebleAboveHz = 4000;
    const double AttackMs = 10, ReleaseMs = 150, BeatDecayMs = 80, RefractoryMs = 120;
    const double ThresholdWindowMs = 1000, ThresholdScale = 1.5, MinFlux = 2.0;

    readonly int sampleRate;
    readonly float[] ring = new float[FftSize];
    readonly double[] window = new double[FftSize], re = new double[FftSize], im = new double[FftSize];
    readonly double[] prevNorm = new double[FftSize / 2];
    readonly int[] bandLo = new int[BandCount], bandHi = new int[BandCount];
    readonly bool[] isBass = new bool[BandCount], isTreble = new bool[BandCount];
    readonly float[] bands = new float[BandCount];
    readonly double[] raw = new double[BandCount]; // this analysis' unsmoothed band values
    readonly double[] fluxHistory;
    readonly double attack, release, beatDecay;
    readonly int refractoryHops;
    int ringPos, sinceHop, historyPos, historyCount;
    double historySum;
    long hopIndex, lastOnsetHop = long.MinValue / 2;
    float bass, mid, treble, level, beat;

    /// <summary>Number of beats (onsets) detected since construction.</summary>
    public int BeatCount { get; private set; }

    /// <summary>Creates an analyzer for one sample rate.</summary>
    /// <param name="sampleRate">Samples per second of the mono input; at least 32000 so 16 kHz fits under nyquist.</param>
    /// <exception cref="ArgumentOutOfRangeException">The rate is below 32000 or above 384000.</exception>
    public AudioAnalyzer(int sampleRate)
    {
        if (sampleRate < 2 * MaxHz || sampleRate > 384000)
            throw new ArgumentOutOfRangeException("sampleRate", "audio: sample rate " + sampleRate + " Hz is outside 32000-384000 (set the output device to 44.1 or 48 kHz)");
        this.sampleRate = sampleRate;
        for (int i = 0; i < FftSize; i++) window[i] = 0.5 - 0.5 * Math.Cos(2 * Math.PI * i / FftSize);
        double binHz = (double)sampleRate / FftSize;
        for (int b = 0; b < BandCount; b++) {
            double lo = BandLowHz(b), hi = BandLowHz(b + 1), center = Math.Sqrt(lo * hi);
            int first = (int)Math.Ceiling(lo / binHz), last = (int)Math.Ceiling(hi / binHz) - 1;
            if (last < first) first = last = (int)Math.Round(center / binHz); // band narrower than a bin
            bandLo[b] = Math.Max(1, Math.Min(FftSize / 2 - 1, first));
            bandHi[b] = Math.Max(bandLo[b], Math.Min(FftSize / 2 - 1, last));
            isBass[b] = center < BassBelowHz;
            isTreble[b] = center > TrebleAboveHz;
        }
        double hopMs = 1000.0 * Hop / sampleRate;
        attack = 1 - Math.Exp(-hopMs / AttackMs);
        release = 1 - Math.Exp(-hopMs / ReleaseMs);
        beatDecay = Math.Exp(-hopMs / BeatDecayMs);
        refractoryHops = (int)Math.Ceiling(RefractoryMs / hopMs);
        fluxHistory = new double[Math.Max(1, (int)Math.Round(ThresholdWindowMs / hopMs))];
    }

    /// <summary>Lower edge of a band in hertz (log spacing from MinHz to MaxHz).</summary>
    /// <param name="band">Band index 0..BandCount; BandCount gives the top edge (MaxHz).</param>
    /// <returns>The edge frequency in hertz.</returns>
    public static double BandLowHz(int band) { return MinHz * Math.Pow(MaxHz / MinHz, (double)band / BandCount); }

    /// <summary>The band that contains a frequency.</summary>
    /// <param name="hz">Frequency in hertz.</param>
    /// <returns>The band index, or -1 when the frequency is below MinHz or at or above MaxHz.</returns>
    /// <example>AudioAnalyzer.BandOf(440) == 6</example>
    public static int BandOf(double hz)
    {
        if (hz < MinHz || hz >= MaxHz) return -1;
        int b = (int)Math.Floor(BandCount * Math.Log(hz / MinHz) / Math.Log(MaxHz / MinHz));
        return Math.Max(0, Math.Min(BandCount - 1, b));
    }

    /// <summary>Appends mono samples; runs one analysis per Hop samples.</summary>
    /// <param name="samples">Mono samples, -1..1 full scale.</param>
    /// <param name="count">How many samples of the buffer to use, from index 0.</param>
    /// <example>analyzer.Push(packet, frames);</example>
    public void Push(float[] samples, int count)
    {
        for (int i = 0; i < count; i++) Append(samples[i]);
    }

    /// <summary>Appends digital silence, so envelopes release while the device sends no packets.</summary>
    /// <param name="count">How many zero samples to append.</param>
    public void PushSilence(int count)
    {
        for (int i = 0; i < count; i++) Append(0f);
    }

    /// <summary>Writes one sample into the ring and analyzes on every Hop-th sample.</summary>
    /// <param name="x">The sample.</param>
    void Append(float x)
    {
        ring[ringPos] = x;
        ringPos = (ringPos + 1) % FftSize;
        if (++sinceHop >= Hop) { sinceHop = 0; Analyze(); }
    }

    /// <summary>A copy of the current smoothed values.</summary>
    /// <returns>A new frame; later analyses do not change it.</returns>
    public AudioFrame Snapshot()
    {
        return new AudioFrame { Bands = (float[])bands.Clone(), Bass = bass, Mid = mid, Treble = treble, Level = level, Beat = beat };
    }

    /// <summary>Maps a linear magnitude (1 = full-scale sine) to 0..1 through the dB floor.</summary>
    /// <param name="mag">Linear magnitude, 0 or more.</param>
    /// <returns>0 at or below FloorDb, 1 at 0 dB and above.</returns>
    static double Norm(double mag)
    {
        if (mag <= 0) return 0;
        double n = (20 * Math.Log10(mag) - FloorDb) / -FloorDb;
        return n < 0 ? 0 : n > 1 ? 1 : n;
    }

    /// <summary>One smoothing step: fast toward a louder value, slow toward a quieter one.</summary>
    /// <param name="prev">The current envelope value.</param>
    /// <param name="next">The new raw value.</param>
    /// <returns>The new envelope value.</returns>
    float Ease(float prev, double next)
    {
        double k = next > prev ? attack : release;
        double v = prev + (next - prev) * k;
        return v < 1e-6 ? 0f : (float)v; // flush denormal tails to an exact zero
    }

    /// <summary>Windows the last FftSize samples, runs the fft and updates bands, level and beat.</summary>
    void Analyze()
    {
        double energy = 0;
        for (int i = 0; i < FftSize; i++) {
            double x = ring[(ringPos + i) % FftSize];
            energy += x * x;
            re[i] = x * window[i];
            im[i] = 0;
        }
        Fft.Forward(re, im);

        // magnitude of a hann-windowed full-scale sine is FftSize / 4, so that reads 1 (0 dB)
        double scale = 4.0 / FftSize, flux = 0;
        Array.Clear(raw, 0, BandCount);
        for (int k = 1; k < FftSize / 2; k++) {
            double n = Norm(Math.Sqrt(re[k] * re[k] + im[k] * im[k]) * scale);
            if (n > prevNorm[k]) flux += n - prevNorm[k];
            prevNorm[k] = n;
        }
        for (int b = 0; b < BandCount; b++)
            for (int k = bandLo[b]; k <= bandHi[b]; k++) raw[b] = Math.Max(raw[b], prevNorm[k]);

        double rawBass = 0, rawMid = 0, rawTreble = 0;
        for (int b = 0; b < BandCount; b++) {
            bands[b] = Ease(bands[b], raw[b]);
            if (isBass[b]) rawBass = Math.Max(rawBass, raw[b]);
            else if (isTreble[b]) rawTreble = Math.Max(rawTreble, raw[b]);
            else rawMid = Math.Max(rawMid, raw[b]);
        }
        bass = Ease(bass, rawBass);
        mid = Ease(mid, rawMid);
        treble = Ease(treble, rawTreble);
        level = Ease(level, Norm(Math.Sqrt(2 * energy / FftSize))); // rms x sqrt 2: a full-scale sine reads 1

        Onset(flux);
        hopIndex++;
    }

    /// <summary>Fires a beat when the flux clears its adaptive threshold outside the refractory period.</summary>
    /// <param name="flux">This analysis' spectral flux.</param>
    void Onset(double flux)
    {
        double mean = historyCount > 0 ? historySum / historyCount : 0;
        double threshold = Math.Max(MinFlux, mean * ThresholdScale);
        if (flux > threshold && hopIndex - lastOnsetHop >= refractoryHops) {
            beat = 1f;
            BeatCount++;
            lastOnsetHop = hopIndex;
        } else {
            beat = beat * beatDecay < 1e-4 ? 0f : (float)(beat * beatDecay);
        }
        if (historyCount == fluxHistory.Length) historySum -= fluxHistory[historyPos]; else historyCount++;
        fluxHistory[historyPos] = flux;
        historySum += flux;
        historyPos = (historyPos + 1) % fluxHistory.Length;
    }

    /// <summary>The json line for one frame: {"t":"audio","active":true,"b":[...],"bass","mid","treble","lvl","beat"}.</summary>
    /// <param name="f">The frame to write.</param>
    /// <returns>One json object, no newline, three decimals at most, invariant culture.</returns>
    /// <example>Emit(AudioAnalyzer.FrameJson(analyzer.Snapshot()));</example>
    public static string FrameJson(AudioFrame f)
    {
        var sb = new StringBuilder("{\"t\":\"audio\",\"active\":true,\"b\":[", 200);
        for (int i = 0; i < f.Bands.Length; i++) {
            if (i > 0) sb.Append(',');
            sb.Append(Num(f.Bands[i]));
        }
        sb.Append("],\"bass\":").Append(Num(f.Bass)).Append(",\"mid\":").Append(Num(f.Mid))
          .Append(",\"treble\":").Append(Num(f.Treble)).Append(",\"lvl\":").Append(Num(f.Level))
          .Append(",\"beat\":").Append(Num(f.Beat)).Append('}');
        return sb.ToString();
    }

    /// <summary>The json line sent once when the output has been silent for AudioActivity.InactiveAfterMs.</summary>
    public const string InactiveJson = "{\"t\":\"audio\",\"active\":false}";

    /// <summary>Formats a value with at most three decimals, invariant culture.</summary>
    /// <param name="v">The value.</param>
    /// <returns>The number as json text.</returns>
    static string Num(float v) { return v.ToString("0.###", CultureInfo.InvariantCulture); }
}

/// <summary>In-place radix-2 fft.</summary>
static class Fft
{
    /// <summary>Forward transform of re + i*im, in place.</summary>
    /// <param name="re">Real parts; length a power of two.</param>
    /// <param name="im">Imaginary parts; same length.</param>
    /// <exception cref="ArgumentException">The length is not a power of two or the arrays differ in length.</exception>
    public static void Forward(double[] re, double[] im)
    {
        int n = re.Length;
        if (n != im.Length || n == 0 || (n & (n - 1)) != 0) throw new ArgumentException("fft: arrays must share a power-of-two length");
        for (int i = 1, j = 0; i < n; i++) {
            int bit = n >> 1;
            for (; (j & bit) != 0; bit >>= 1) j ^= bit;
            j ^= bit;
            if (i < j) {
                double t = re[i]; re[i] = re[j]; re[j] = t;
                t = im[i]; im[i] = im[j]; im[j] = t;
            }
        }
        for (int len = 2; len <= n; len <<= 1) {
            double ang = -2 * Math.PI / len, wr = Math.Cos(ang), wi = Math.Sin(ang);
            for (int i = 0; i < n; i += len) {
                double cr = 1, ci = 0;
                for (int k = 0; k < len / 2; k++) {
                    int a = i + k, b = a + len / 2;
                    double xr = re[b] * cr - im[b] * ci, xi = re[b] * ci + im[b] * cr;
                    re[b] = re[a] - xr; im[b] = im[a] - xi;
                    re[a] += xr; im[a] += xi;
                    double nr = cr * wr - ci * wi;
                    ci = cr * wi + ci * wr;
                    cr = nr;
                }
            }
        }
    }
}

/// <summary>The render mix format, parsed from WAVEFORMATEX / WAVEFORMATEXTENSIBLE bytes.</summary>
sealed class WaveFormat
{
    public int Channels, SampleRate, BitsPerSample, BlockAlign;
    public bool IsFloat;

    /// <summary>Parses a format block as GetMixFormat returns it.</summary>
    /// <param name="wfx">At least 18 bytes; 40 for WAVEFORMATEXTENSIBLE (tag 0xFFFE).</param>
    /// <returns>The parsed format.</returns>
    /// <exception cref="NotSupportedException">Not float32 or 16/24/32-bit pcm.</exception>
    /// <example>var fmt = WaveFormat.Parse(bytes);</example>
    public static WaveFormat Parse(byte[] wfx)
    {
        if (wfx == null || wfx.Length < 16) throw new NotSupportedException("audio: mix format block is shorter than WAVEFORMATEX (16 bytes)");
        int tag = BitConverter.ToUInt16(wfx, 0);
        if (tag == 0xFFFE && wfx.Length >= 28) tag = BitConverter.ToInt32(wfx, 24); // SubFormat guid's first field
        var f = new WaveFormat {
            Channels = BitConverter.ToUInt16(wfx, 2),
            SampleRate = BitConverter.ToInt32(wfx, 4),
            BlockAlign = BitConverter.ToUInt16(wfx, 12),
            BitsPerSample = BitConverter.ToUInt16(wfx, 14),
            IsFloat = tag == 3
        };
        bool ok = f.Channels > 0 && f.BlockAlign == f.Channels * f.BitsPerSample / 8 &&
                  (f.IsFloat ? f.BitsPerSample == 32 : tag == 1 && (f.BitsPerSample == 16 || f.BitsPerSample == 24 || f.BitsPerSample == 32));
        if (!ok)
            throw new NotSupportedException("audio: output mix format (tag " + tag + ", " + f.BitsPerSample + "-bit, " + f.Channels +
                                            " channels) is not float32 or 16/24/32-bit pcm; pick another format in Sound settings > output device > Advanced");
        return f;
    }

    /// <summary>Averages interleaved frames into mono floats, -1..1.</summary>
    /// <param name="raw">Interleaved sample bytes, at least frames x BlockAlign.</param>
    /// <param name="frames">Number of frames to convert.</param>
    /// <param name="mono">Destination, at least frames long.</param>
    /// <returns>The largest absolute mono sample (0 for silence).</returns>
    /// <example>float peak = fmt.Downmix(raw, frames, mono);</example>
    public float Downmix(byte[] raw, int frames, float[] mono)
    {
        int bytes = BitsPerSample / 8;
        float peak = 0;
        for (int f = 0; f < frames; f++) {
            double sum = 0;
            int at = f * BlockAlign;
            for (int c = 0; c < Channels; c++, at += bytes) sum += Sample(raw, at);
            float m = (float)(sum / Channels);
            mono[f] = m;
            float a = m < 0 ? -m : m;
            if (a > peak) peak = a;
        }
        return peak;
    }

    /// <summary>Reads one sample at a byte offset in this format.</summary>
    /// <param name="raw">Sample bytes.</param>
    /// <param name="at">Byte offset of the sample.</param>
    /// <returns>The sample, -1..1.</returns>
    double Sample(byte[] raw, int at)
    {
        if (IsFloat) return BitConverter.ToSingle(raw, at);
        switch (BitsPerSample) {
            case 16: return BitConverter.ToInt16(raw, at) / 32768.0;
            case 24: return ((raw[at] << 8 | raw[at + 1] << 16 | raw[at + 2] << 24) >> 8) / 8388608.0;
            default: return BitConverter.ToInt32(raw, at) / 2147483648.0;
        }
    }
}

/// <summary>
/// When the feed sends: loopback delivers no packets while nothing plays, so silence is inferred
/// from time. frames go out at ~30 Hz while sound is recent; after InactiveAfterMs without sound,
/// one Inactive and then nothing until sound returns.
/// </summary>
sealed class AudioActivity
{
    public enum Action { None, Frame, Inactive }
    public const long FrameMs = 33, SilenceFillAfterMs = 250, InactiveAfterMs = 2000;
    public const int ActivePollMs = 10, IdlePollMs = 100;
    public const float AudibleFloor = 1e-4f; // peak below this (-80 dBFS) counts as silence

    long lastAudible, lastEmit;

    /// <summary>True while sound was heard within InactiveAfterMs.</summary>
    public bool Active { get; private set; }

    /// <summary>How long the capture loop sleeps between polls: short while active, long while idle.</summary>
    public int PollMs { get { return Active ? ActivePollMs : IdlePollMs; } }

    /// <summary>Advances the state for one poll.</summary>
    /// <param name="nowMs">Monotonic time in milliseconds.</param>
    /// <param name="audible">True when this poll delivered a sample at or above AudibleFloor.</param>
    /// <returns>What to emit now: a frame, the one inactive message, or nothing.</returns>
    /// <example>if (gate.Tick(clock.ElapsedMilliseconds, peak >= AudioActivity.AudibleFloor) == AudioActivity.Action.Frame) Emit(...);</example>
    public Action Tick(long nowMs, bool audible)
    {
        if (audible) {
            lastAudible = nowMs;
            if (!Active) { Active = true; lastEmit = nowMs - FrameMs; }
        }
        if (!Active) return Action.None;
        if (nowMs - lastAudible >= InactiveAfterMs) { Active = false; return Action.Inactive; }
        if (nowMs - lastEmit < FrameMs) return Action.None;
        // keep the 30 Hz schedule when polls jitter; restart it after a long stall
        lastEmit = nowMs - lastEmit < 2 * FrameMs ? lastEmit + FrameMs : nowMs;
        return Action.Frame;
    }

    /// <summary>True when the loop should feed zeros: active, but no sound for SilenceFillAfterMs.</summary>
    /// <param name="nowMs">Monotonic time in milliseconds.</param>
    /// <returns>Whether to push silence into the analyzer.</returns>
    public bool NeedsSilenceFill(long nowMs) { return Active && nowMs - lastAudible >= SilenceFillAfterMs; }
}
