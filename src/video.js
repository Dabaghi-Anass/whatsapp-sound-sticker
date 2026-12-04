'use strict'

const fs = require('fs')
const path = require('path')
const { downloadContentFromMessage } = require('@whiskeysockets/baileys')

function unwrapMessage(message) {
  let current = message
  while (current) {
    if (current.ephemeralMessage?.message) {
      current = current.ephemeralMessage.message
    } else if (current.viewOnceMessage?.message) {
      current = current.viewOnceMessage.message
    } else if (current.viewOnceMessageV2?.message) {
      current = current.viewOnceMessageV2.message
    } else {
      break
    }
  }
  return current
}

function extractImageVideoCommand(rawMessage) {
  const message = unwrapMessage(rawMessage)
  if (!message) return null

  const text = (
    message.imageMessage?.caption ||
    message.extendedTextMessage?.text ||
    message.conversation ||
    ''
  ).trim()
  const match = text.match(/^\/video(?:\s+([\s\S]*))?$/i)
  if (!match) return null

  const contextInfo =
    message.imageMessage?.contextInfo || message.extendedTextMessage?.contextInfo
  const quoted = unwrapMessage(contextInfo?.quotedMessage)
  return {
    prompt: (match[1] || '').trim(),
    imageMessage: message.imageMessage || quoted?.imageMessage || null,
  }
}

async function downloadImageBuffer(imageMessage) {
  const stream = await downloadContentFromMessage(imageMessage, 'image')
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  return Buffer.concat(chunks)
}

function imageExtension(mimetype) {
  const extensions = {
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'image/webp': '.webp',
  }
  const extension = extensions[mimetype]
  if (!extension) throw new Error(`Unsupported image type: ${mimetype || 'unknown'}`)
  return extension
}

function safeFilePart(value) {
  return String(value || `job-${Date.now()}`).replace(/[^a-zA-Z0-9_-]/g, '_')
}

async function react(sock, message, emoji) {
  try {
    await sock.sendMessage(message.key.remoteJid, {
      react: { text: emoji, key: message.key },
    })
  } catch (err) {
    console.warn(`[bot] reaction ${emoji} failed:`, err?.message || err)
  }
}

class VideoQueue {
  constructor(config) {
    this.config = config
    this.queue = []
    this.busy = false
    this.client = null
    fs.mkdirSync(config.tmpDir, { recursive: true })
  }

  enqueue(sock, message, command) {
    this.queue.push({ sock, message, command })
    console.log(`[bot] queued /video ${message.key?.id} from ${message.key?.remoteJid} (pending=${this.queue.length})`)
    this.pump()
  }

  async pump() {
    if (this.busy) return
    const job = this.queue.shift()
    if (!job) return
    this.busy = true
    try {
      await this.processJob(job)
    } finally {
      this.busy = false
      this.pump()
    }
  }

  getClient() {
    if (!this.config.magicHourApiKey) {
      throw new Error('MAGIC_HOUR_API_KEY is not configured')
    }
    if (!this.client) {
      const { Client } = require('magic-hour')
      this.client = new Client({ token: this.config.magicHourApiKey })
    }
    return this.client
  }

  async processJob({ sock, message, command }) {
    const id = safeFilePart(message.key?.id)
    const prefix = `[bot] /video ${id}:`
    const chatJid = message.key?.remoteJid
    let imagePath
    const outputPaths = []

    console.log(`${prefix} processing from ${chatJid}`)
    await react(sock, message, '⏳')

    try {
      if (!command.prompt) throw new Error('Usage: reply to an image with /video followed by a prompt')
      if (!command.imageMessage) throw new Error('Reply to an image with /video followed by a prompt')

      const client = this.getClient()
      const extension = imageExtension(command.imageMessage.mimetype)
      imagePath = path.join(this.config.tmpDir, `${Date.now()}-${id}${extension}`)
      const imageBuffer = await downloadImageBuffer(command.imageMessage)
      if (!imageBuffer.length) throw new Error('Downloaded image is empty')
      fs.writeFileSync(imagePath, imageBuffer)

      const response = await client.v1.imageToVideo.generate(
        {
          style: { prompt: command.prompt },
          assets: { imageFilePath: imagePath },
          endSeconds: 3.0,
          name: `WhatsApp image-to-video ${id}`,
          audio: true,
          model: 'minimax-h3',
          resolution: '480p',
        },
        {
          waitForCompletion: true,
          downloadOutputs: true,
          downloadDirectory: this.config.tmpDir,
        },
      )

      const downloadedPaths = response.downloadedPaths || response.downloaded_paths || []
      outputPaths.push(...downloadedPaths.filter((filePath) => typeof filePath === 'string'))
      const outputPath = outputPaths.find((filePath) => fs.existsSync(filePath))
      if (!outputPath) {
        const downloadErrors = response.downloadErrors || []
        const detail = downloadErrors.map((error) => error.message || String(error)).join('; ')
        throw new Error(detail || `Magic Hour returned no downloaded video (status: ${response.status || 'unknown'})`)
      }

      await sock.sendMessage(
        chatJid,
        { video: { url: outputPath }, mimetype: 'video/mp4' },
        { quoted: message },
      )
      console.log(`${prefix} SENT video from project ${response.id}`)
      await react(sock, message, '✅')
    } catch (err) {
      console.error(`${prefix} FAILED:`, err?.message || err)
      await react(sock, message, '❌')
      if (!this.config.silentMode) {
        try {
          await sock.sendMessage(
            chatJid,
            { text: `Failed to create video: ${err?.message || 'unknown error'}` },
            { quoted: message },
          )
        } catch (_) {}
      }
    } finally {
      for (const filePath of [imagePath, ...outputPaths]) {
        if (!filePath) continue
        try {
          fs.unlinkSync(filePath)
        } catch (_) {}
      }
    }
  }
}

module.exports = { VideoQueue, extractImageVideoCommand }
