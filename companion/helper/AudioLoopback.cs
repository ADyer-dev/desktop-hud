// AudioLoopback: HudHelper's loopback audio feed (issue #3), the com half. part of the HudHelper
// class so it reuses the wasapi interop declared with the voice notes (IMMDeviceEnumerator,
// IAudioClient, IAudioCaptureClient) and Emit/Json. the analysis is AudioAnalyzer.cs (pure, tested).
//
// what it opens: the default RENDER endpoint in shared-mode loopback (LoopbackEndpoint), i.e. the
// mix the speakers play. never the microphone. off until the companion sends "audio on".
// privacy: packets are downmixed into reused buffers and handed to the analyzer; only band levels
// leave the process, and nothing here writes a file.
// silence: loopback sends no packets while nothing plays, so AudioActivity infers it from time.
// device switch: the default render endpoint id is re-read every 2 s; a change re-initializes.

using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;

static partial class HudHelper
{
    static volatile bool loopbackOn = false;
    static readonly AutoResetEvent loopbackSignal = new AutoResetEvent(false);
    static string lastLoopbackError = null;
    const long DEVICE_CHECK_MS = 2000;
    const int LOOPBACK_RETRY_MS = 3000;
    const long LOOPBACK_BUFFER_HNS = 2000000; // 200 ms engine buffer (100 ns units), drained every 10 ms

    /// <summary>Handles the "audio on|off" stdin command.</summary>
    /// <param name="arg">"on" or "off".</param>
    /// <exception cref="ArgumentException">Anything else.</exception>
    static void SetLoopback(string arg)
    {
        if (arg == "on") loopbackOn = true;
        else if (arg == "off") loopbackOn = false;
        else throw new ArgumentException("audio: unknown argument \"" + arg + "\" (use \"audio on\" or \"audio off\")");
        loopbackSignal.Set();
    }

    /// <summary>The loopback thread: idles while off, captures while on, retries after a failure.</summary>
    /// <remarks>Runs on its own MTA thread, so the com objects are created and used on one thread.</remarks>
    static void LoopbackLoop()
    {
        while (true) {
            if (!loopbackOn) { loopbackSignal.WaitOne(); continue; }
            bool restartNow = false;
            try { restartNow = RunLoopback(); lastLoopbackError = null; }
            catch (COMException e) { LoopbackError(LoopbackMessage(e)); }
            catch (Exception e) { LoopbackError("audio capture failed: " + e.Message); }
            Emit(AudioAnalyzer.InactiveJson);
            if (loopbackOn && !restartNow) loopbackSignal.WaitOne(LOOPBACK_RETRY_MS);
        }
    }

    /// <summary>Emits an error line once per distinct message, so a retry loop does not flood the log.</summary>
    /// <param name="message">What went wrong and what to do.</param>
    static void LoopbackError(string message)
    {
        if (message == lastLoopbackError) return;
        lastLoopbackError = message;
        Emit("{\"t\":\"error\",\"message\":" + Json(message) + "}");
    }

    /// <summary>The loopback hresults a user can act on, in words.</summary>
    /// <param name="e">The com error.</param>
    /// <returns>An actionable message.</returns>
    static string LoopbackMessage(COMException e)
    {
        switch ((uint)e.ErrorCode) {
            case 0x80070490: return "audio: no output device (set a default playback device in Sound settings)";
            case 0x88890004: return "audio: the output device was unplugged or disabled; retrying";
            case 0x8889000A: return "audio: the output device is in exclusive use by another app";
            default: return "audio: output capture error 0x" + ((uint)e.ErrorCode).ToString("X8") + ": " + e.Message;
        }
    }

    /// <summary>The id of the current default render endpoint.</summary>
    /// <param name="en">The device enumerator.</param>
    /// <returns>The endpoint id string.</returns>
    /// <exception cref="COMException">No default output device.</exception>
    static string DefaultRenderId(IMMDeviceEnumerator en)
    {
        IMMDevice dev;
        en.GetDefaultAudioEndpoint(LoopbackEndpoint.DataFlow, LoopbackEndpoint.Role, out dev);
        try { string id; dev.GetId(out id); return id; }
        finally { Marshal.ReleaseComObject(dev); }
    }

    /// <summary>Captures the default render endpoint until "audio off" or a device switch.</summary>
    /// <returns>True when the default device changed (re-initialize right away), false on "audio off".</returns>
    /// <exception cref="COMException">Device missing, unplugged or refused.</exception>
    /// <exception cref="NotSupportedException">The mix format is not one WaveFormat reads.</exception>
    static bool RunLoopback()
    {
        IMMDeviceEnumerator en = null; IMMDevice dev = null; IAudioClient client = null; IAudioCaptureClient cap = null;
        IntPtr mix = IntPtr.Zero;
        bool started = false;
        try {
            en = (IMMDeviceEnumerator)Activator.CreateInstance(Type.GetTypeFromCLSID(CLSID_MMDeviceEnumerator));
            en.GetDefaultAudioEndpoint(LoopbackEndpoint.DataFlow, LoopbackEndpoint.Role, out dev);
            string devId;
            dev.GetId(out devId);
            object o;
            dev.Activate(ref IID_IAudioClient, 0x17 /* CLSCTX_ALL */, IntPtr.Zero, out o);
            client = (IAudioClient)o;
            client.GetMixFormat(out mix);
            var wfx = new byte[18 + (ushort)Marshal.ReadInt16(mix, 16)]; // WAVEFORMATEX + cbSize extra bytes
            Marshal.Copy(mix, wfx, 0, wfx.Length);
            var fmt = WaveFormat.Parse(wfx);
            client.Initialize(0 /* shared */, LoopbackEndpoint.StreamFlags, LOOPBACK_BUFFER_HNS, 0, mix, IntPtr.Zero);
            client.GetService(ref IID_IAudioCaptureClient, out o);
            cap = (IAudioCaptureClient)o;
            client.Start();
            started = true;

            var analyzer = new AudioAnalyzer(fmt.SampleRate);
            var gate = new AudioActivity();
            var raw = new byte[0];
            var mono = new float[0];
            var clock = Stopwatch.StartNew();
            long lastTick = 0, lastDeviceCheck = 0;
            while (loopbackOn) {
                loopbackSignal.WaitOne(gate.PollMs);
                long now = clock.ElapsedMilliseconds;
                float peak;
                int frames = DrainLoopback(cap, fmt, analyzer, ref raw, ref mono, out peak);
                // no packets = nothing playing: feed zeros for the elapsed time so the bands fall
                if (frames == 0 && gate.NeedsSilenceFill(now))
                    analyzer.PushSilence((int)Math.Min(fmt.SampleRate / 4, (now - lastTick) * fmt.SampleRate / 1000));
                lastTick = now;
                switch (gate.Tick(now, peak >= AudioActivity.AudibleFloor)) {
                    case AudioActivity.Action.Frame: Emit(AudioAnalyzer.FrameJson(analyzer.Snapshot())); break;
                    case AudioActivity.Action.Inactive: Emit(AudioAnalyzer.InactiveJson); break;
                }
                if (now - lastDeviceCheck >= DEVICE_CHECK_MS) {
                    lastDeviceCheck = now;
                    if (DefaultRenderId(en) != devId) return true;
                }
            }
            return false;
        } finally {
            if (started) { try { client.Stop(); } catch { } }
            if (mix != IntPtr.Zero) Marshal.FreeCoTaskMem(mix);
            foreach (object c in new object[] { cap, client, dev, en }) if (c != null) Marshal.ReleaseComObject(c);
        }
    }

    /// <summary>Hands every queued loopback packet to the analyzer as mono floats.</summary>
    /// <param name="cap">The capture client.</param>
    /// <param name="fmt">The mix format.</param>
    /// <param name="analyzer">Receives the samples.</param>
    /// <param name="raw">Reused byte buffer; grown when a packet is larger.</param>
    /// <param name="mono">Reused mono buffer; grown when a packet is larger.</param>
    /// <param name="peak">Largest absolute sample across the packets (0 when none or all silent).</param>
    /// <returns>Frames delivered, silent packets included.</returns>
    /// <exception cref="COMException">GetBuffer failed (device invalidated).</exception>
    static int DrainLoopback(IAudioCaptureClient cap, WaveFormat fmt, AudioAnalyzer analyzer, ref byte[] raw, ref float[] mono, out float peak)
    {
        peak = 0;
        int total = 0;
        uint packet;
        cap.GetNextPacketSize(out packet);
        while (packet > 0) {
            IntPtr data; uint frames, flags; ulong devPos, qpcPos;
            int hr = cap.GetBuffer(out data, out frames, out flags, out devPos, out qpcPos);
            if (hr < 0) Marshal.ThrowExceptionForHR(hr);
            int n = (int)frames;
            if (mono.Length < n) mono = new float[n];
            if ((flags & AUDCLNT_BUFFERFLAGS_SILENT) != 0 || n == 0) {
                Array.Clear(mono, 0, n);
            } else {
                int bytes = n * fmt.BlockAlign;
                if (raw.Length < bytes) raw = new byte[bytes];
                Marshal.Copy(data, raw, 0, bytes);
                peak = Math.Max(peak, fmt.Downmix(raw, n, mono));
            }
            cap.ReleaseBuffer(frames);
            analyzer.Push(mono, n);
            total += n;
            cap.GetNextPacketSize(out packet);
        }
        return total;
    }
}
