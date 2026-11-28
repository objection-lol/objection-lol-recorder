<template>
  <v-main class="pa-4">
    <v-alert
      v-if="notice"
      class="mb-2"
      :color="notice.type"
      variant="tonal"
      density="compact"
      :icon="notice.type === 'error' ? 'mdi-alert-circle-outline' : 'mdi-check-circle-outline'"
      @click="handleNoticeClick"
      style="cursor: pointer"
    >
      <div class="notice-text">{{ notice.text }}</div>
    </v-alert>

    <v-text-field
      v-model="url"
      label="Objection ID"
      placeholder="E.g. https://objection.lol/objection/1 or 1"
      hide-details
      :disabled="busy"
    />

    <v-number-input
      v-model="fps"
      label="FPS"
      control-variant="stacked"
      :min="1"
      :max="60"
      tile
      hide-details
      :disabled="busy"
    />

    <v-number-input
      v-model="appendSeconds"
      label="Append Seconds"
      control-variant="stacked"
      :min="0"
      tile
      hide-details
      :disabled="busy"
    />

    <v-row class="mt-4" no-gutters>
      <template v-if="status">
        <v-col cols="8" class="pr-2">
          <v-progress-linear
            height="36"
            color="primary"
            :indeterminate="statusProgress === null"
            :model-value="statusProgress ?? 0"
            :max="100"
          >
            <span class="status-text">{{ statusText }}</span>
          </v-progress-linear>
        </v-col>

        <v-col cols="4" class="pl-2">
          <v-btn color="error" :disabled="stopping" @click="handleStopRecording" block> Stop </v-btn>
        </v-col>
      </template>

      <template v-else>
        <v-col cols="6" class="pr-2">
          <v-btn color="primary" @click="handleStartRecording" :disabled="startedRecording" block> Record </v-btn>
        </v-col>

        <v-col cols="6" class="pl-2">
          <v-btn @click="handleGoToSettings" :disabled="startedRecording" block> Settings </v-btn>
        </v-col>
      </template>
    </v-row>
  </v-main>
</template>

<script setup>
import { computed, onMounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';

// Kept alive by App.vue's <KeepAlive include="MainView">.
defineOptions({ name: 'MainView' });

const url = ref('');
const fps = ref(30);
const appendSeconds = ref(0);
/** @type {import('vue').Ref<{ type: 'error' | 'success', text: string, path?: string } | null>} */
const notice = ref(null);

/** True while the save dialog is open, before the recording starts. */
const startedRecording = ref(false);
/** @type {import('vue').Ref<RecordingStatus | null>} The running recording's progress. */
const status = ref(null);
const stopping = ref(false);

const busy = computed(() => startedRecording.value || status.value !== null);

const formatTime = (ms) => {
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
};

const statusProgress = computed(() =>
  status.value?.phase === 'downloading' && !stopping.value ? Math.round((status.value.progress ?? 0) * 100) : null
);

const statusText = computed(() => {
  if (stopping.value) return 'Stopping…';
  switch (status.value?.phase) {
    case 'downloading':
      return `Downloading renderer (first time only) ${statusProgress.value}%`;
    case 'starting':
      return 'Starting…';
    case 'loading':
      return 'Loading scene…';
    case 'recording':
      return `Recording… ${formatTime(status.value.videoMs ?? 0)}`;
    case 'mixing':
      return 'Mixing sound…';
    case 'saving':
      return 'Saving video…';
    default:
      return '';
  }
});

const { push } = useRouter();

// Make room for the notice above the form
watch(notice, (newValue) => {
  if (window.electronAPI) {
    window.electronAPI.adjustWindowHeight(!!newValue);
  }
});

// Watch for fps or appendSeconds changes and save settings
watch(
  [fps, appendSeconds],
  () => {
    if (!busy.value) {
      saveSettings();
    }
  },
  { deep: true }
);

const handleNoticeClick = () => {
  if (!notice.value || !window.electronAPI) return;

  if (notice.value.type === 'success') {
    window.electronAPI.showInFolder(notice.value.path);
  } else {
    window.electronAPI.showErrorDialog('Error', notice.value.text);
  }
};

const showError = (text) => {
  notice.value = { type: 'error', text };
};

const handleStartRecording = async () => {
  // get numbers only from objection url
  const urlRegex = /(\d+)/g;
  const match = url.value.match(urlRegex);

  if (!match || match.length < 1) {
    showError('Please provide a valid objection url.');
    return;
  }

  if (url.value.includes('/case')) {
    showError('Cannot record cases.');
    return;
  }

  if (!window.electronAPI) {
    showError('ElectronAPI not available.');
    return;
  }

  startedRecording.value = true;
  notice.value = null;

  try {
    const outputPath = await window.electronAPI.showSaveDialog();

    if (!outputPath) {
      // User canceled the save dialog
      return;
    }

    await saveSettings();

    stopping.value = false;
    status.value = { phase: 'starting' };

    window.electronAPI.loadObjectionRecord({
      id: parseInt(match[0]),
      fps: parseInt(fps.value || 30),
      appendSeconds: parseInt(appendSeconds.value || 0),
      outputPath: outputPath,
    });
  } catch (error) {
    showError(`Error: ${error.message || 'Failed to start recording'}`);
  } finally {
    startedRecording.value = false;
  }
};

const handleStopRecording = () => {
  if (window.electronAPI) {
    stopping.value = true;
    window.electronAPI.stopRecording();
  }
};

const handleRecordingStatus = (newStatus) => {
  if (status.value) status.value = newStatus;
};

const handleRecordingFinished = (outputPath) => {
  status.value = null;
  stopping.value = false;
  const name = String(outputPath).split(/[\\/]/).pop();
  notice.value = { type: 'success', text: `Saved ${name}. Click to show it in its folder.`, path: outputPath };
};

/**
 * @param {string} message - Error message from the recording process
 */
const handleRecordingFailed = (message) => {
  status.value = null;
  stopping.value = false;
  showError(`Recording failed: ${message}`);
};

const handleRecordingCancelled = () => {
  status.value = null;
  stopping.value = false;
};

const handleGoToSettings = () => {
  push('/settings');
};

const saveSettings = async () => {
  if (!window.electronAPI) return;

  try {
    await window.electronAPI.saveSettings({
      fps: parseInt(fps.value || 30),
      appendSeconds: parseInt(appendSeconds.value || 0),
    });
  } catch (error) {
    console.error('Failed to save settings:', error);
  }
};

const loadSettings = async () => {
  if (!window.electronAPI) return;

  try {
    const settings = await window.electronAPI.loadSettings();

    if (settings) {
      fps.value = settings.fps;
      appendSeconds.value = settings.appendSeconds;
    }
  } catch (error) {
    console.error('Failed to load settings:', error);
  }
};

onMounted(() => {
  if (window.electronAPI) {
    window.electronAPI.onRecordingStatus(handleRecordingStatus);
    window.electronAPI.onRecordingFinished(handleRecordingFinished);
    window.electronAPI.onRecordingFailed(handleRecordingFailed);
    window.electronAPI.onRecordingCancelled(handleRecordingCancelled);

    loadSettings();
  }
});
</script>

<style scoped>
.notice-text {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 100%;
  display: block;
}

.status-text {
  font-size: 0.875rem;
  font-weight: 500;
}
</style>
