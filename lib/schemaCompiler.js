import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

try {
    Gio._promisify(Gio.Subprocess.prototype, 'wait_check_async');
} catch {
    // Already promisified
}

function getMtimeMicros(fileInfo) {
    const sec = fileInfo.get_attribute_uint64('time::modified');
    const usec = fileInfo.get_attribute_uint32('time::modified-usec');
    return sec * 1_000_000 + usec;
}

/**
 * Determine whether `<extDir>/schemas` contains `*.gschema.xml` files that
 * need compiling (missing or older `gschemas.compiled`).
 *
 * @param {Gio.File} extDir
 * @returns {boolean}
 */
export function needsSchemaCompilation(extDir) {
    const schemasDir = extDir.get_child('schemas');
    let fileEnum;
    try {
        fileEnum = schemasDir.enumerate_children(
            'standard::name,standard::type,time::modified,time::modified-usec',
            Gio.FileQueryInfoFlags.NONE,
            null);
    } catch {
        return false;
    }

    let newestXml = 0;
    let compiledMtime = 0;
    let hasXml = false;

    let info;
    while ((info = fileEnum.next_file(null)) !== null) {
        if (info.get_file_type() !== Gio.FileType.REGULAR)
            continue;
        const name = info.get_name();
        if (name.endsWith('.gschema.xml')) {
            hasXml = true;
            const mtime = getMtimeMicros(info);
            if (mtime > newestXml)
                newestXml = mtime;
        } else if (name === 'gschemas.compiled') {
            compiledMtime = getMtimeMicros(info);
        }
    }
    fileEnum.close(null);

    if (!hasXml)
        return false;
    return compiledMtime === 0 || newestXml > compiledMtime;
}

async function runCompile(argv) {
    const proc = Gio.Subprocess.new(
        argv,
        Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
    await proc.wait_check_async(null);
}

/**
 * Compile `<extDir>/schemas` with `glib-compile-schemas` if missing or stale.
 *
 * @param {Gio.File} extDir
 * @returns {Promise<{compiled: boolean, strict?: boolean}>}
 */
export async function compileSchemasIfNeeded(extDir) {
    if (!needsSchemaCompilation(extDir))
        return {compiled: false};

    const schemasPath = extDir.get_child('schemas').get_path();
    try {
        await runCompile(['glib-compile-schemas', '--strict', schemasPath]);
        return {compiled: true, strict: true};
    } catch {
        // Some third-party extensions have non-strict schema warnings; retry without --strict
        await runCompile(['glib-compile-schemas', schemasPath]);
        return {compiled: true, strict: false};
    }
}
