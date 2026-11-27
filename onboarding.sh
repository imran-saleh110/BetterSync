#!/bin/bash

cd ~/Projects/bettersync
npm run build
mkdir -p /home/imran/Documents/ObsidianNotes/.obsidian/plugins/bettersync
cp main.js manifest.json styles.css /home/imran/Documents/ObsidianNotes/.obsidian/plugins/bettersync/
