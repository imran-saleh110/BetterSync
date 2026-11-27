#!/bin/bash

cd ~/Projects/obsync
npm run build
mkdir -p /home/imran/Documents/ObsidianNotes/.obsidian/plugins/obsync
cp main.js manifest.json /home/imran/Documents/ObsidianNotes/.obsidian/plugins/obsync/
