import Gio from 'gi://Gio';
import GioUnix from 'gi://GioUnix';
import GLib from 'gi://GLib';

const name = 'org.gnome.Shell.Extensions.SdnControls';
const path = '/org/gnome/Shell/Extensions/SdnControls';
const loop = new GLib.MainLoop(null, false);
const proxy = Gio.DBusProxy.new_for_bus_sync(Gio.BusType.SESSION, Gio.DBusProxyFlags.DO_NOT_AUTO_START,
    null, name, path, name, null);
const input = new Gio.DataInputStream({base_stream: new GioUnix.InputStream({fd: 0})});
proxy.connect('g-signal', (_, _sender, signal, args) => {
    if (signal === 'Event') print(args.deepUnpack()[0]);
});
proxy.connect('notify::g-name-owner', () => loop.quit());
function send(line) {
    const [reply] = proxy.call_sync('Command', new GLib.Variant('(s)', [line]), 0, 1500, null).deepUnpack();
    if (reply) print(reply);
}
function read() {
    input.read_line_async(0, null, (_, result) => {
        try {
            const [line] = input.read_line_finish_utf8(result);
            if (line === null) { loop.quit(); return; }
            send(line);
            read();
        } catch (e) {
            printerr(e.message);
            loop.quit();
        }
    });
}
send(['open', ARGV[0], ARGV[1], ...ARGV.slice(-2)].join(' '));
read();
loop.run();
