UUID := hot-extension-reload@hot-extension-reload.local
SCHEMA_DIR := schemas
INSTALL_DIR := $(HOME)/.local/share/gnome-shell/extensions/$(UUID)
BUNDLE := $(UUID).shell-extension.zip

.PHONY: all schemas test install uninstall pack clean

all: schemas

schemas:
	glib-compile-schemas --strict $(SCHEMA_DIR)

test: schemas
	gjs -m tests/test_hot_reload.mjs

install: schemas
	mkdir -p "$(INSTALL_DIR)/lib" "$(INSTALL_DIR)/schemas"
	cp -f metadata.json extension.js prefs.js stylesheet.css "$(INSTALL_DIR)/"
	cp -f lib/*.js "$(INSTALL_DIR)/lib/"
	cp -f schemas/*.gschema.xml schemas/gschemas.compiled "$(INSTALL_DIR)/schemas/"
	@echo "Installed $(UUID) to $(INSTALL_DIR)"

uninstall:
	rm -rf "$(INSTALL_DIR)"
	@echo "Removed $(INSTALL_DIR)"

pack: schemas
	rm -f "$(BUNDLE)"
	gnome-extensions pack --force \
		--extra-source=lib \
		--schema=schemas/org.gnome.shell.extensions.hot-extension-reload.gschema.xml \
		--out-dir=. .
	@echo "Packed $(BUNDLE)"

clean:
	rm -f "$(SCHEMA_DIR)/gschemas.compiled" "$(BUNDLE)"
