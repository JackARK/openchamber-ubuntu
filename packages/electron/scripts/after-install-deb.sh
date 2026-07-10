#!/bin/bash
# electron-builder runs this script via `fpm --after-install` for the .deb
# target. Refresh hicolor icon cache and desktop database so the freshly
# installed icon and .desktop entry show up immediately in launchers.
set -e

if hash gtk-update-icon-cache 2>/dev/null && [ -d /usr/share/icons/hicolor ]; then
  gtk-update-icon-cache -f -t /usr/share/icons/hicolor || true
fi

if hash update-desktop-database 2>/dev/null && [ -d /usr/share/applications ]; then
  update-desktop-database /usr/share/applications || true
fi

exit 0