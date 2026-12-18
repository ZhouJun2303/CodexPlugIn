using System.Threading;

namespace CodexPlugIn.Monitor;

internal sealed class MonitorActivation : IDisposable
{
    private const string EventName = @"Local\CodexPlugIn.DesktopMonitor.Show";
    private readonly EventWaitHandle? _signal;
    private readonly Thread? _thread;
    private volatile bool _stopped;

    public MonitorActivation(Action activate)
    {
        try
        {
            _signal = new EventWaitHandle(false, EventResetMode.AutoReset, EventName);
            _thread = new Thread(() =>
            {
                while (!_stopped)
                {
                    try
                    {
                        if (_signal.WaitOne(500)) activate();
                    }
                    catch { break; }
                }
            }) { IsBackground = true, Name = "CodexPlugIn monitor activation" };
            _thread.Start();
        }
        catch
        {
            _signal?.Dispose();
            _signal = null;
        }
    }

    public static void ActivateExisting(int timeoutMs = 1500)
    {
        long until = Environment.TickCount64 + Math.Max(0, timeoutMs);
        do
        {
            try
            {
                using var signal = EventWaitHandle.OpenExisting(EventName);
                signal.Set();
                return;
            }
            catch (WaitHandleCannotBeOpenedException)
            {
                if (Environment.TickCount64 >= until) return;
                Thread.Sleep(50);
            }
            catch { return; }
        } while (true);
    }

    public void Dispose()
    {
        _stopped = true;
        try { _signal?.Set(); } catch { /* already disposed */ }
        _thread?.Join(300);
        _signal?.Dispose();
    }
}
