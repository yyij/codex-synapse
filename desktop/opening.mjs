const bridge = window.synapseDesktop;
const showError = (message) => {
  document.getElementById('opening-title').textContent = '暂时无法打开这个工作区';
  document.getElementById('opening-message').textContent = message;
  document.getElementById('opening-progress').hidden = true;
  document.getElementById('opening-actions').hidden = false;
};
bridge.onCommand((message) => { if (message?.error) showError(message.error); });
document.getElementById('choose').addEventListener('click', () => bridge.chooseWorkspace().catch((error) => showError(error.message)));
document.getElementById('demo').addEventListener('click', () => bridge.switchMode('demo').catch((error) => showError(error.message)));
