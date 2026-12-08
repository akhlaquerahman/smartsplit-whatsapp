const mongoose = require('mongoose');

const COLLECTION_NAME = process.env.MONGODB_AUTH_COLLECTION || 'whatsapp_bridge_auth';

const authEntrySchema = new mongoose.Schema(
  {
    _id: { type: String, required: true },
    type: { type: String, required: true, index: true },
    keyId: { type: String, required: true },
    valueJson: { type: String, required: true }
  },
  {
    collection: COLLECTION_NAME,
    timestamps: true,
    versionKey: false
  }
);

const getAuthModel = () =>
  mongoose.models.WhatsAppBridgeAuth || mongoose.model('WhatsAppBridgeAuth', authEntrySchema);

const encodeDocId = (type, id) => `${type}::${id}`;

const hasMongoCredentials = async () => {
  if (mongoose.connection.readyState !== 1) return false;
  const Model = getAuthModel();
  const exists = await Model.exists({ _id: 'creds' });
  return Boolean(exists);
};

const clearMongoAuthState = async () => {
  if (mongoose.connection.readyState !== 1) return;
  const Model = getAuthModel();
  await Model.deleteMany({});
};

/**
 * Baileys v7-compatible MongoDB auth state adapter so linked WhatsApp sessions
 * survive Render free-tier restarts and redeploys without re-scanning QR codes.
 */
const useMongoAuthState = async (baileys) => {
  const { initAuthCreds, BufferJSON, proto } = baileys;
  const Model = getAuthModel();

  const readDoc = async (docId) => {
    const doc = await Model.findById(docId).lean();
    if (!doc?.valueJson) return null;
    return JSON.parse(doc.valueJson, BufferJSON.reviver);
  };

  const writeDoc = async (docId, type, keyId, data) => {
    const valueJson = JSON.stringify(data, BufferJSON.replacer);
    await Model.findByIdAndUpdate(
      docId,
      { $set: { type, keyId, valueJson } },
      { upsert: true, new: true }
    );
  };

  const creds = (await readDoc('creds')) || initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          if (!Array.isArray(ids) || ids.length === 0) return {};
          const docIds = ids.map((id) => encodeDocId(type, id));
          const docs = await Model.find({ _id: { $in: docIds } }).lean();
          const byId = new Map(docs.map((d) => [d._id, d.valueJson]));

          const result = {};
          for (const id of ids) {
            const raw = byId.get(encodeDocId(type, id));
            if (!raw) continue;
            let value = JSON.parse(raw, BufferJSON.reviver);
            if (type === 'app-state-sync-key' && value) {
              value = proto.Message.AppStateSyncKeyData.fromObject(value);
            }
            if (value !== null && value !== undefined) {
              result[id] = value;
            }
          }
          return result;
        },

        set: async (data) => {
          const ops = [];
          for (const type of Object.keys(data || {})) {
            const entries = data[type] || {};
            for (const keyId of Object.keys(entries)) {
              const value = entries[keyId];
              const docId = encodeDocId(type, keyId);
              if (value) {
                ops.push({
                  updateOne: {
                    filter: { _id: docId },
                    update: {
                      $set: {
                        type,
                        keyId,
                        valueJson: JSON.stringify(value, BufferJSON.replacer)
                      }
                    },
                    upsert: true
                  }
                });
              } else {
                ops.push({
                  deleteOne: { filter: { _id: docId } }
                });
              }
            }
          }
          if (ops.length > 0) {
            await Model.bulkWrite(ops, { ordered: false });
          }
        },

        clear: async () => {
          await Model.deleteMany({ _id: { $ne: 'creds' } });
        },

        list: async function* (type) {
          const docs = await Model.find({ type }).lean();
          for (const doc of docs) {
            if (!doc?.valueJson) continue;
            let value = JSON.parse(doc.valueJson, BufferJSON.reviver);
            if (type === 'app-state-sync-key' && value) {
              value = proto.Message.AppStateSyncKeyData.fromObject(value);
            }
            if (value !== null && value !== undefined) {
              yield [doc.keyId, value];
            }
          }
        },

        listIds: async function* (type) {
          const docs = await Model.find({ type }).select('keyId').lean();
          for (const doc of docs) {
            yield doc.keyId;
          }
        }
      }
    },

    saveCreds: async () => {
      await writeDoc('creds', 'creds', 'creds', creds);
    }
  };
};

module.exports = {
  useMongoAuthState,
  hasMongoCredentials,
  clearMongoAuthState
};
