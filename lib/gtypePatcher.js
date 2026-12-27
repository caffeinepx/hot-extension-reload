import GObject from 'gi://GObject';

const DUPLICATE_GTYPE_REGEX = /^Type name (\S+) is already registered$/;

/**
 * Scoped wrapper for `GObject.registerClass` that transparently deduplicates
 * colliding GLib GType names ONLY when the registration originates from a
 * hot-reloaded extension's symlink cache path.
 */
export class GTypePatcher {
    #original = null;
    #counter = 0;
    #cacheMarker;

    /**
     * @param {string} cacheMarker - Substring identifying hot-reloaded module stack frames
     */
    constructor(cacheMarker) {
        this.#cacheMarker = cacheMarker;
    }

    get enabled() {
        return this.#original !== null;
    }

    enable() {
        if (this.#original)
            return;

        const original = GObject.registerClass;
        this.#original = original;
        const patcher = this;

        GObject.registerClass = function (...args) {
            try {
                return original.apply(this, args);
            } catch (error) {
                const match = error?.message?.match(DUPLICATE_GTYPE_REGEX);
                if (!match)
                    throw error;

                const stack = `${error?.stack ?? ''}\n${new Error().stack ?? ''}`;
                if (!stack.includes(patcher.#cacheMarker))
                    throw error;

                const hasMeta = args.length === 2;
                const metaInfo = hasMeta ? {...args[0]} : {};
                const klass = hasMeta ? args[1] : args[0];
                const baseName = match[1];

                let candidate;
                do {
                    candidate = `${baseName}_hr${++patcher.#counter}`;
                } while (GObject.type_from_name(candidate));

                metaInfo.GTypeName = candidate;
                return original.call(this, metaInfo, klass);
            }
        };
    }

    disable() {
        if (!this.#original)
            return;
        GObject.registerClass = this.#original;
        this.#original = null;
    }
}
