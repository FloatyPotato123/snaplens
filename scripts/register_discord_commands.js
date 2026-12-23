#!/usr/bin/env node
/**
 * One-time script to register the "Get Deck Code" Discord Message Context Menu command
 * for both Server Install (guild) and Personal Install (user) contexts.
 *
 * Usage:
 *   DISCORD_APPLICATION_ID=<id> DISCORD_BOT_TOKEN=<token> node scripts/register_discord_commands.js
 */

const appId = process.env.DISCORD_APPLICATION_ID;
const botToken = process.env.DISCORD_BOT_TOKEN;

if (!appId || !botToken) {
    console.error('Missing env vars. Run:');
    console.error('  DISCORD_APPLICATION_ID=<id> DISCORD_BOT_TOKEN=<token> node scripts/register_discord_commands.js');
    process.exit(1);
}

const commands = [
    {
        name: 'Get Deck Code',
        type: 3,                   // MESSAGE context menu (right-click / long-press a message)
        integration_types: [0, 1], // 0 = Guild Install (server), 1 = User Install (personal)
        contexts: [0, 1, 2]        // 0 = Guild, 1 = Bot DM, 2 = Private channel / Group DM
    },
    {
        name: 'deck',
        description: 'Scan a Marvel Snap deck screenshot and post the deck code',
        type: 1,                   // CHAT_INPUT slash command
        options: [
            {
                name: 'image',
                description: 'Marvel Snap deck screenshot',
                type: 11,          // ATTACHMENT
                required: true
            }
        ],
        integration_types: [0, 1],
        contexts: [0, 1, 2]
    }
];

(async () => {
    const url = `https://discord.com/api/v10/applications/${appId}/commands`;
    const res = await fetch(url, {
        method: 'PUT',
        headers: {
            Authorization: `Bot ${botToken}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify(commands)
    });

    const body = await res.text();
    if (!res.ok) {
        console.error(`Failed to register commands (HTTP ${res.status}):`, body);
        process.exit(1);
    }
    console.log('Registered Discord commands successfully:');
    console.log(body);
})();
