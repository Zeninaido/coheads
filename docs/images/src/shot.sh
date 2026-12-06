#!/bin/sh
# Renders how-it-works.{ja,en}.html to ../how-it-works.{ja,en}.png at 2x, cutting the empty space below the content.
# Needs Google Chrome, ImageMagick and the Noto Sans JP font.
cd "$(dirname "$0")"
for l in ja en; do
  google-chrome --headless=new --no-sandbox --disable-gpu --hide-scrollbars --window-size=1280,760 \
    --force-device-scale-factor=2 --screenshot=/tmp/hiw.$l.png "file://$PWD/how-it-works.$l.html" 2>/dev/null
  h=$(convert /tmp/hiw.$l.png -trim -format '%[fx:page.y+h]' info:)
  convert /tmp/hiw.$l.png -crop 2560x$((h + 72))+0+0 +repage ../how-it-works.$l.png
done
