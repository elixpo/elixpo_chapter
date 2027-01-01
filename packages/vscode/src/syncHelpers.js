/**
 * Pure helpers for VS Code custom editor HTML escaping and edit-echo suppression.
 */

function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function createEditSyncTracker() {
    let pendingEdits = 0;
    let lastWrittenContent = null;

    return {
        beginEdit(content) {
            pendingEdits += 1;
            lastWrittenContent = content;
        },

        endEdit() {
            if (pendingEdits > 0) {
                pendingEdits -= 1;
            }
        },

        resetWrittenContent() {
            lastWrittenContent = null;
        },

        getPendingEdits() {
            return pendingEdits;
        },

        shouldReloadDocument({ isSameDocument, hasContentChanges = true, documentText }) {
            if (!isSameDocument || !hasContentChanges) {
                return false;
            }
            if (pendingEdits > 0) {
                if (lastWrittenContent !== null && documentText === lastWrittenContent) {
                    lastWrittenContent = null;
                }
                return false;
            }
            if (lastWrittenContent !== null && documentText === lastWrittenContent) {
                lastWrittenContent = null;
                return false;
            }
            lastWrittenContent = null;
            return true;
        },
    };
}

module.exports = {
    createEditSyncTracker,
    escapeHtml,
};
