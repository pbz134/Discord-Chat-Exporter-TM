# Discord-Chat-Exporter-TM
Discord-Chat-Exporter-TM is a browser-based script that lets you export and download Discord DMs and servers without a user token.


For an easier setup, use the package provided in the Releases. Otherwise for a manual setup, follow the instructions below.

Tutorial ENGLISH:
- Install the TamperMonkey addon in your browser

- In TamperMonkey, install the provided script "DCE[TamperMonkey].js"

- Open Discord in your browser and navigate to any Server channel, server forum channel or direct message

- Enter an option End Date in the script UI (bottom right corner); Set to something like 2099 to "disable"

- Sometimes, it can happen for Discord to get stuck while scrolling. To fix this, just click on "Export JSON + Media", reload the page, then start a new capture

- New files from an interrupted run should be suffixed with numbers (e.g. filename2.json filename2.txt)

- Once done, click on "Export JSON + Media" again to export the last part of your capture if you haven't done so already

- For a server channel or direct message, execute "process.bat"

- For a server forum channel, execute "processFORUM.bat"

- Once done, see the results in a "_processed" subfolder of your respective output folder


Tutorial DEUTSCH:
- TamperMonkey-Addon im Browser installieren

- In TamperMonkey das Skript "DCE[TamperMonkey].js" installieren

- In Discord (im Browser!) auf einen beliebigen Serverkanal, Server-Forumkanal oder eine beliebige Direktnachricht navigieren

- Unten rechts ein optionales Enddatum angeben (z.B. 2099 um es zu deaktivieren) und auf "Start Capture" klicken

- Manchmal kann es vorkommen, dass das Discord nicht weiter scrollt, dann einfach auf "Export JSON + Media", Seite neu laden und wieder auf "Start Capture" klicken

- Neue Dateien von einem unterbrochenen Lauf mit Zahlen suffixen (z.b. DATEINAME2, DATEINAME3, etc.)

- Wenn fertig, auf "Export JSON + Media" klicken, sofern noch nicht getan

- Für einen Server-Kanal oder eine Direktnachricht "process.bat" ausführen

- Für einen Forum-Kanal "processFORUM.bat" ausführen

- Die Ergebnisse können im Unterordner "_processed" des Output-Ordners eingesehen werden
