// unit tests for AudioAnalyzer.cs (the pure half of HudHelper's loopback audio feed, issue #3):
// synthetic signals only, no device is opened.
//   powershell -NoProfile -ExecutionPolicy Bypass -File companion/helper/tests/run-tests.ps1
// exit code 0 = every test passed.

using System;
using System.Collections.Generic;

static class AudioAnalyzerTests
{
    const int Rate = 48000;

    /// <summary>Builds a sine wave.</summary>
    /// <param name="hz">Frequency in hertz.</param>
    /// <param name="amplitude">Peak amplitude, 0..1 of full scale.</param>
    /// <param name="seconds">Length in seconds.</param>
    /// <returns>The mono samples at 48 kHz.</returns>
    static float[] Sine(double hz, double amplitude, double seconds)
    {
        var s = new float[(int)(Rate * seconds)];
        for (int i = 0; i < s.Length; i++) s[i] = (float)(amplitude * Math.Sin(2 * Math.PI * hz * i / Rate));
        return s;
    }

    /// <summary>Builds a click train: a 2 ms full-scale pulse at a fixed tempo, silence between.</summary>
    /// <param name="bpm">Clicks per minute.</param>
    /// <param name="seconds">Length in seconds.</param>
    /// <returns>The mono samples at 48 kHz.</returns>
    static float[] Clicks(double bpm, double seconds)
    {
        var s = new float[(int)(Rate * seconds)];
        int period = (int)(Rate * 60.0 / bpm), width = Rate / 500;
        for (int start = 0; start < s.Length; start += period)
            for (int i = start; i < Math.Min(s.Length, start + width); i++) s[i] = 1f;
        return s;
    }

    /// <summary>Feeds samples to a fresh analyzer in 480-sample packets (10 ms, the engine period).</summary>
    /// <param name="samples">Mono samples at 48 kHz.</param>
    /// <returns>The analyzer after the last packet.</returns>
    static AudioAnalyzer Run(float[] samples)
    {
        var a = new AudioAnalyzer(Rate);
        var packet = new float[480];
        for (int at = 0; at < samples.Length; at += packet.Length) {
            int n = Math.Min(packet.Length, samples.Length - at);
            Array.Copy(samples, at, packet, 0, n);
            a.Push(packet, n);
        }
        return a;
    }

    /// <summary>Index of the largest value.</summary>
    /// <param name="v">The values.</param>
    /// <returns>The index of the first maximum.</returns>
    static int ArgMax(float[] v)
    {
        int best = 0;
        for (int i = 1; i < v.Length; i++) if (v[i] > v[best]) best = i;
        return best;
    }

    /// <summary>Throws when two values differ.</summary>
    /// <param name="expected">The expected value.</param>
    /// <param name="actual">The actual value.</param>
    /// <exception cref="Exception">The values differ.</exception>
    static void Eq(object expected, object actual)
    {
        if (!Equals(expected, actual)) throw new Exception("expected " + expected + ", got " + actual);
    }

    /// <summary>Throws when a condition is false.</summary>
    /// <param name="ok">The condition.</param>
    /// <param name="what">What was expected, for the failure message.</param>
    /// <exception cref="Exception">The condition is false.</exception>
    static void True(bool ok, string what)
    {
        if (!ok) throw new Exception(what);
    }

    /// <summary>Checks that a sine at a given frequency peaks in the band that contains it.</summary>
    /// <param name="hz">Frequency in hertz.</param>
    /// <exception cref="Exception">The peak is in another band or too weak.</exception>
    static void SineLandsInItsBand(double hz)
    {
        var f = Run(Sine(hz, 0.5, 0.5)).Snapshot();
        int want = AudioAnalyzer.BandOf(hz);
        True(want >= 0, hz + " Hz is inside the band range");
        Eq(want, ArgMax(f.Bands));
        True(f.Bands[want] > 0.85f, "band " + want + " near -6 dB (> 0.85), got " + f.Bands[want]);
    }

    /// <summary>Runs every test and prints one line per test.</summary>
    /// <returns>0 when every test passes, else 1.</returns>
    static int Main()
    {
        var tests = new List<KeyValuePair<string, Action>> {
            T("the loopback endpoint is the render device (speakers), never the capture device (microphone)", () => {
                Eq(0, LoopbackEndpoint.DataFlow); // eRender; eCapture = 1 is the microphone
                Eq(0x00020000u, LoopbackEndpoint.StreamFlags & 0x00020000u); // AUDCLNT_STREAMFLAGS_LOOPBACK
            }),
            T("BandOf maps 440 Hz into band 6 (316-468 Hz) and rejects frequencies outside 30 Hz - 16 kHz", () => {
                Eq(6, AudioAnalyzer.BandOf(440));
                True(AudioAnalyzer.BandLowHz(6) <= 440 && 440 < AudioAnalyzer.BandLowHz(7), "440 Hz between the edges of band 6");
                Eq(0, AudioAnalyzer.BandOf(30));
                Eq(AudioAnalyzer.BandCount - 1, AudioAnalyzer.BandOf(15999));
                Eq(-1, AudioAnalyzer.BandOf(20));
                Eq(-1, AudioAnalyzer.BandOf(16000));
            }),
            T("a 440 Hz sine peaks in its own band", () => SineLandsInItsBand(440)),
            T("a 120 Hz sine peaks in its own band", () => SineLandsInItsBand(120)),
            T("a 1 kHz sine peaks in its own band", () => SineLandsInItsBand(1000)),
            T("a 5 kHz sine peaks in its own band", () => SineLandsInItsBand(5000)),
            T("a 60 Hz sine is bass, not treble", () => {
                var f = Run(Sine(60, 0.5, 0.5)).Snapshot();
                True(f.Bass > 0.8f, "bass > 0.8, got " + f.Bass);
                True(f.Treble < 0.1f, "treble < 0.1, got " + f.Treble);
            }),
            T("an 8 kHz sine is treble, not bass", () => {
                var f = Run(Sine(8000, 0.5, 0.5)).Snapshot();
                True(f.Treble > 0.8f, "treble > 0.8, got " + f.Treble);
                True(f.Bass < 0.1f, "bass < 0.1, got " + f.Bass);
            }),
            T("silence gives zero everywhere and no beats", () => {
                var a = Run(new float[Rate]);
                var f = a.Snapshot();
                foreach (var b in f.Bands) Eq(0f, b);
                Eq(0f, f.Bass); Eq(0f, f.Mid); Eq(0f, f.Treble); Eq(0f, f.Level); Eq(0f, f.Beat);
                Eq(0, a.BeatCount);
            }),
            T("a full-scale sine reads level near 1, a -40 dB sine near 0.43", () => {
                var loud = Run(Sine(440, 1.0, 0.5)).Snapshot().Level;
                var quiet = Run(Sine(440, 0.01, 0.5)).Snapshot().Level;
                True(loud > 0.95f, "loud level > 0.95, got " + loud);
                True(Math.Abs(quiet - 30f / 70f) < 0.03f, "quiet level ~0.43, got " + quiet);
            }),
            T("a 120 bpm click train gives one beat per click (12 in 6 s)", () => {
                Eq(12, Run(Clicks(120, 6)).BeatCount);
            }),
            T("a 150 bpm click train gives one beat per click (15 in 6 s)", () => {
                Eq(15, Run(Clicks(150, 6)).BeatCount);
            }),
            T("a steady tone gives at most one beat (its onset)", () => {
                True(Run(Sine(440, 0.5, 3)).BeatCount <= 1, "at most 1 beat");
            }),
            T("beat is 1 right after a click and decays within 400 ms", () => {
                var s = new float[Rate];
                for (int i = 0; i < Rate / 500; i++) s[i] = 1f;
                var a = new AudioAnalyzer(Rate);
                a.Push(s, 2400); // 50 ms: the click and a few hops
                True(a.Snapshot().Beat > 0.5f, "beat > 0.5 just after the click, got " + a.Snapshot().Beat);
                var rest = new float[Rate / 2];
                a.Push(rest, rest.Length);
                True(a.Snapshot().Beat < 0.05f, "beat < 0.05 after 500 ms, got " + a.Snapshot().Beat);
            }),
            T("envelopes fall after the sound stops", () => {
                var a = Run(Sine(440, 0.5, 0.5));
                var z = new float[Rate];
                a.Push(z, z.Length);
                True(a.Snapshot().Bands[6] < 0.01f, "band 6 < 0.01 after 1 s of silence, got " + a.Snapshot().Bands[6]);
            }),
            T("44.1 kHz input maps the same frequency to the same band", () => {
                var s = new float[44100 / 2];
                for (int i = 0; i < s.Length; i++) s[i] = (float)(0.5 * Math.Sin(2 * Math.PI * 1000 * i / 44100));
                var a = new AudioAnalyzer(44100);
                a.Push(s, s.Length);
                Eq(AudioAnalyzer.BandOf(1000), ArgMax(a.Snapshot().Bands));
            }),
            T("the constructor rejects a sample rate the fft cannot cover", () => {
                bool threw = false;
                try { new AudioAnalyzer(8000); } catch (ArgumentOutOfRangeException) { threw = true; }
                True(threw, "8 kHz throws ArgumentOutOfRangeException (16 kHz band edge above nyquist)");
            }),
            T("FrameJson writes the compact audio message with invariant decimals", () => {
                var f = new AudioFrame { Bands = new float[AudioAnalyzer.BandCount], Bass = 0.5f, Mid = 0.25f, Treble = 0.125f, Level = 1f, Beat = 0f };
                f.Bands[0] = 0.33333f;
                string j = AudioAnalyzer.FrameJson(f);
                True(j.StartsWith("{\"t\":\"audio\",\"active\":true,\"b\":[0.333,0,"), "prefix, got " + j);
                True(j.EndsWith("],\"bass\":0.5,\"mid\":0.25,\"treble\":0.125,\"lvl\":1,\"beat\":0}"), "suffix, got " + j);
                Eq("{\"t\":\"audio\",\"active\":false}", AudioAnalyzer.InactiveJson);
            }),
            T("WaveFormat parses a float32 stereo WAVEFORMATEXTENSIBLE mix format", () => {
                var w = WaveFormat.Parse(Wfx(0xFFFE, 2, 48000, 32, 3));
                Eq(2, w.Channels); Eq(48000, w.SampleRate); Eq(32, w.BitsPerSample); Eq(8, w.BlockAlign); Eq(true, w.IsFloat);
            }),
            T("WaveFormat parses a plain 16-bit pcm format", () => {
                var w = WaveFormat.Parse(Wfx(1, 2, 44100, 16, 0));
                Eq(false, w.IsFloat); Eq(16, w.BitsPerSample); Eq(4, w.BlockAlign);
            }),
            T("WaveFormat rejects 8-bit pcm with an actionable message", () => {
                bool threw = false;
                try { WaveFormat.Parse(Wfx(1, 2, 48000, 8, 0)); } catch (NotSupportedException e) { threw = e.Message.Contains("8-bit"); }
                True(threw, "NotSupportedException naming the 8-bit format");
            }),
            T("Downmix averages float32 stereo into mono and reports the peak", () => {
                var w = WaveFormat.Parse(Wfx(0xFFFE, 2, 48000, 32, 3));
                var raw = new byte[16];
                Buffer.BlockCopy(new float[] { 1f, 0f, -0.5f, -0.5f }, 0, raw, 0, 16);
                var mono = new float[2];
                float peak = w.Downmix(raw, 2, mono);
                Eq(0.5f, mono[0]); Eq(-0.5f, mono[1]); Eq(0.5f, peak);
            }),
            T("Downmix scales 16-bit pcm to -1..1", () => {
                var w = WaveFormat.Parse(Wfx(1, 1, 48000, 16, 0));
                var raw = new byte[4];
                Buffer.BlockCopy(new short[] { 16384, -32768 }, 0, raw, 0, 4);
                var mono = new float[2];
                w.Downmix(raw, 2, mono);
                Eq(0.5f, mono[0]); Eq(-1f, mono[1]);
            }),
            T("Downmix decodes 24-bit pcm", () => {
                var w = WaveFormat.Parse(Wfx(1, 1, 48000, 24, 0));
                var raw = new byte[] { 0x00, 0x00, 0x40, 0x00, 0x00, 0xC0 }; // +0.5, -0.5
                var mono = new float[2];
                w.Downmix(raw, 2, mono);
                Eq(0.5f, mono[0]); Eq(-0.5f, mono[1]);
            }),
            T("AudioActivity emits frames at ~30 Hz while audible", () => {
                var g = new AudioActivity();
                int frames = 0;
                for (long t = 0; t < 1000; t += 10) if (g.Tick(t, true) == AudioActivity.Action.Frame) frames++;
                True(frames >= 29 && frames <= 31, "29-31 frames in 1 s, got " + frames);
                Eq(AudioActivity.ActivePollMs, g.PollMs);
            }),
            T("AudioActivity goes inactive once after 2 s without sound, then stays quiet", () => {
                var g = new AudioActivity();
                g.Tick(0, true);
                int inactive = 0, frames = 0;
                for (long t = 10; t <= 5000; t += 10) {
                    var act = g.Tick(t, false);
                    if (act == AudioActivity.Action.Inactive) { inactive++; True(t >= 2000 && t <= 2010, "inactive at 2 s, got " + t); }
                    if (act == AudioActivity.Action.Frame) { frames++; True(t < 2000, "no frames after inactive, got one at " + t); }
                }
                Eq(1, inactive);
                True(frames > 0, "frames keep flowing (decaying) until the 2 s mark");
                Eq(AudioActivity.IdlePollMs, g.PollMs);
            }),
            T("AudioActivity starts silent and wakes on sound", () => {
                var g = new AudioActivity();
                Eq(AudioActivity.Action.None, g.Tick(0, false));
                Eq(AudioActivity.Action.Frame, g.Tick(100, true));
                Eq(true, g.Active);
            }),
            T("AudioActivity.NeedsSilenceFill only after 250 ms without packets while active", () => {
                var g = new AudioActivity();
                g.Tick(0, true);
                Eq(false, g.NeedsSilenceFill(200));
                Eq(true, g.NeedsSilenceFill(260));
            }),
        };

        int failed = 0;
        foreach (var t in tests) {
            try { t.Value(); Console.WriteLine("ok   " + t.Key); }
            catch (Exception e) { failed++; Console.WriteLine("FAIL " + t.Key + ": " + e.Message); }
        }
        Console.WriteLine((tests.Count - failed) + "/" + tests.Count + " passed");
        return failed == 0 ? 0 : 1;
    }

    /// <summary>Builds WAVEFORMATEX bytes (40 bytes, WAVEFORMATEXTENSIBLE when tag is 0xFFFE).</summary>
    /// <param name="tag">wFormatTag: 1 pcm, 3 float, 0xFFFE extensible.</param>
    /// <param name="channels">nChannels.</param>
    /// <param name="rate">nSamplesPerSec.</param>
    /// <param name="bits">wBitsPerSample.</param>
    /// <param name="subFormat">First field of the SubFormat guid (1 pcm, 3 float); used only when extensible.</param>
    /// <returns>The format block.</returns>
    static byte[] Wfx(int tag, int channels, int rate, int bits, int subFormat)
    {
        var b = new byte[tag == 0xFFFE ? 40 : 18];
        int align = channels * bits / 8;
        BitConverter.GetBytes((ushort)tag).CopyTo(b, 0);
        BitConverter.GetBytes((ushort)channels).CopyTo(b, 2);
        BitConverter.GetBytes(rate).CopyTo(b, 4);
        BitConverter.GetBytes(rate * align).CopyTo(b, 8);
        BitConverter.GetBytes((ushort)align).CopyTo(b, 12);
        BitConverter.GetBytes((ushort)bits).CopyTo(b, 14);
        BitConverter.GetBytes((ushort)(b.Length - 18)).CopyTo(b, 16);
        if (tag == 0xFFFE) BitConverter.GetBytes(subFormat).CopyTo(b, 24);
        return b;
    }

    /// <summary>Pairs a test name with its body.</summary>
    /// <param name="name">What the test checks.</param>
    /// <param name="body">Throws on failure.</param>
    /// <returns>The pair.</returns>
    static KeyValuePair<string, Action> T(string name, Action body) { return new KeyValuePair<string, Action>(name, body); }
}
