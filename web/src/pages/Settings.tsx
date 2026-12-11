import { Select } from "@base-ui/react/select";
import { Check, CheckCircle2, ChevronDown, ExternalLink, LoaderCircle, Lock, Plus, RotateCcw, Save, Trash2 } from "lucide-react";
import { useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { PublicDirectoryHero } from "../components/PublicDirectoryHero";
import { Switch } from "../components/ui/switch";
import { useWallet } from "../lib/WalletContext";
import { isKnownVersion } from "../lib/suite-compat";
import {
  DEFAULT_PROFILE,
  MAX_SUITE_NAME_LENGTH,
  NETWORK_PROFILES,
  canCustomizeSuites,
  configForProfile,
  configForSuite,
  customSuiteDisplayName,
  defaultSuitePreferences,
  formatError,
  limitSuiteName,
  loadSuitePreferences,
  normalizeSuitePreferences,
  saveSuitePreferences,
  verifySuite,
  type CustomSuite,
  type NetworkProfileId,
  type SuitePreferences,
} from "../lib/chain";

const TESTNET_WALLETS = [
  { label: "MetaMask Wallet", inj: "inj1w5v3vhwpk7v8csaqxv5pzzfzvgaqn8qfuh5p5d", evm: "0x7519165DC1B7987C43A03328110922623A099C09" },
  { label: "Test Wallet 2", inj: "inj1ylxm0a96uxsfk5j7xza7jyycs6zvz9k4r9vkuc", evm: "0x27CDB7F4BAE1A09B525E30BBE910988684C116D5" },
  { label: "igit-dev", inj: "inj1sh4v00qgzjy25a73mqheew8q200punaglrzec5", evm: "0x85EAC7BC081488AA77D1D82F9CB8E053DE1E4FA8" },
  { label: "dev", inj: "inj1p6dn32ss5cxnfgcw8n4mu08x9vc2tskhnj7y3j", evm: "0x0E9B38AA10A60D34A30E3CEBBE3CE62B30A5C2D7" },
  { label: "collab-bob", inj: "inj1kwq44vsld7zk2l9d8vvgn7dkjh4jgvlffhqp3d", evm: "0xB3815AB21F6F85657CAD3B1889F9B695EB2433E9" },
  { label: "Suite v5 Deployer", inj: "inj1fg4lgnxm4phpc4hd2nedgm59h5nf9hyxkplmd0", evm: "0x4a2Bf44Cdba86e1C56Ed54F2D46E85BD2692Dc86" },
  { label: "Suite v5 Moderator", inj: "inj1dcmcyckt2fxv3azjg0haee0urhmsszjr9j7exu", evm: "0x6e378262cb524CC8f45243eFDce5Fc1dF7080a43" },
];

export default function Settings() {
  const [profileId, setProfileId] = useState<NetworkProfileId>(DEFAULT_PROFILE);
  const [preferences, setPreferences] = useState(() => loadSuitePreferences(DEFAULT_PROFILE));
  const [suitePanelOpen, setSuitePanelOpen] = useState(false);
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [savingUserProfile, setSavingUserProfile] = useState(false);
  const [userProfileError, setUserProfileError] = useState("");
  const { allowMultipleWallets, setAllowMultipleWallets, openWalletManager } = useWallet();
  const suiteEditable = canCustomizeSuites();
  const profile = NETWORK_PROFILES[profileId];

  const updatePreferences = (next: SuitePreferences) => {
    setPreferences(next);
    setSaved(false);
    setSaveError("");
  };

  const setProfile = (next: NetworkProfileId | null) => {
    if (next === null || next === profileId) return;
    setProfileId(next);
    updatePreferences(loadSuitePreferences(next));
  };

  const addSuite = () => {
    const id = Math.max(0, ...preferences.customSuites.map((suite) => suite.id)) + 1;
    updatePreferences({
      ...preferences,
      customSuites: [...preferences.customSuites, { id, name: "", address: "", enabled: true }],
    });
  };

  const editSuite = (id: number, patch: Partial<Omit<CustomSuite, "id">>) => {
    updatePreferences({
      ...preferences,
      customSuites: preferences.customSuites.map((suite) => suite.id === id ? { ...suite, ...patch } : suite),
    });
  };

  const removeSuite = (id: number) => {
    updatePreferences({ ...preferences, customSuites: preferences.customSuites.filter((suite) => suite.id !== id) });
  };

  const toggleOfficialSuite = (address: string, enabled: boolean) => {
    const disabled = preferences.disabledOfficialSuites;
    updatePreferences({
      ...preferences,
      disabledOfficialSuites: enabled ? disabled.filter((entry) => entry !== address) : [...disabled, address],
    });
  };

  const persist = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!suiteEditable) return;
    setSaving(true);
    setSaved(false);
    setSaveError("");
    try {
      const next = normalizeSuitePreferences(profileId, preferences);
      const previous = new Map(loadSuitePreferences(profileId).customSuites.map((suite) => [suite.address, suite]));
      const suites = next.customSuites.filter(({ address, enabled }) => !previous.has(address) || (enabled && !previous.get(address)?.enabled));
      const cfg = configForProfile(profileId);
      for (const { name, address } of suites) {
        try {
          const { version } = await verifySuite(configForSuite(cfg, address), true);
          if (!isKnownVersion(version)) throw new Error(`Suite v${version} is unsupported in Settings. Use a Suite v3 or v4 address.`);
        } catch (error) {
          throw new Error(`${name}: ${formatError(error)}`);
        }
      }
      saveSuitePreferences(profileId, next);
      setPreferences(next);
      setSaved(true);
    } catch (error) {
      setSaveError(formatError(error));
    } finally {
      setSaving(false);
    }
  };

  const updateMultipleWalletPreference = async (enabled: boolean) => {
    setSavingUserProfile(true);
    setUserProfileError("");
    try {
      await setAllowMultipleWallets(enabled);
    } catch (error) {
      setUserProfileError(formatError(error));
    } finally {
      setSavingUserProfile(false);
    }
  };

  return (
    <div className="settings-page">
      <PublicDirectoryHero variant="settings" />
      <div className="page-heading">
        <div>
          <h2>Settings</h2>
          <p>Configure the network profile and inspect local test wallets.</p>
        </div>
      </div>

      <section className="card settings settings-user-profile" aria-labelledby="user-profile-title">
        <div className="settings-suite-heading">
          <div>
            <h2 id="user-profile-title" className="settings-section-title">User profile</h2>
            <p className="muted settings-section-copy">
              Choose whether this browser shares one active wallet across tabs or keeps a separate wallet in each tab.
            </p>
          </div>
          <Switch
            aria-labelledby="multiple-wallets-label"
            checked={allowMultipleWallets}
            onCheckedChange={(enabled) => void updateMultipleWalletPreference(enabled)}
            disabled={savingUserProfile}
          />
        </div>
        <div className="settings-user-profile-actions">
          <span id="multiple-wallets-label">Allow multiple wallets in this browser</span>
          <button type="button" onClick={openWalletManager}>Manage wallets</button>
        </div>
        {userProfileError && <div className="error settings-save-error" role="alert">{userProfileError}</div>}
      </section>

      <section className="card settings" aria-labelledby="network-settings-title">
        <h2 id="network-settings-title" className="settings-section-title">Network profile</h2>
        <p className="muted settings-section-copy">
          View the chain and RPC endpoint for this profile.
        </p>

        <Select.Root<NetworkProfileId> id="network-profile" value={profileId} onValueChange={setProfile} disabled={saving} modal={false}>
          <Select.Label className="settings-profile-label">Profile</Select.Label>
          <Select.Trigger className="settings-profile-trigger">
            <Select.Value className="settings-profile-value">{profile.label}</Select.Value>
            <Select.Icon className="settings-profile-chevron">
              <ChevronDown size={16} aria-hidden="true" />
            </Select.Icon>
          </Select.Trigger>
          <Select.Portal>
            <Select.Positioner className="settings-profile-positioner" align="start" sideOffset={4} alignItemWithTrigger={false}>
              <Select.Popup className="settings-profile-popup">
                <Select.List>
                  {Object.values(NETWORK_PROFILES).map((option) => (
                    <Select.Item key={option.id} value={option.id} label={option.label} className="settings-profile-option">
                      <Select.ItemText>{option.label}</Select.ItemText>
                      <Select.ItemIndicator>
                        <Check size={16} aria-hidden="true" />
                      </Select.ItemIndicator>
                    </Select.Item>
                  ))}
                </Select.List>
              </Select.Popup>
            </Select.Positioner>
          </Select.Portal>
        </Select.Root>

        <div className="settings-profile-meta mono">
          <span>EVM chain <b>{profile.evmChainId}</b></span>
          <span>RPC <b>{profile.evmRpc}</b></span>
        </div>

        <form className="settings-suite-directories" onSubmit={persist}>
          <div className="settings-suite-heading">
            <h3 id="custom-suite-label" className="settings-section-title">Choose SuiteDirectory</h3>
            {suiteEditable ? (
              <Switch
                aria-labelledby="custom-suite-label"
                aria-controls="suite-directory-options"
                checked={suitePanelOpen}
                onCheckedChange={setSuitePanelOpen}
                onContextMenu={(event) => {
                  event.preventDefault();
                  setSuitePanelOpen(true);
                }}
                disabled={saving}
              />
            ) : <span className="settings-locked-note"><Lock size={13} /> Locked on this deployment</span>}
          </div>
          {profile.previewSuiteDirectories?.map(({ name, address }) => (
            <div key={address} className="settings-suite-row settings-suite-preview">
              <div>
                <strong>{name}</strong>
                <a className="mono" href={`${profile.evmExplorer}/address/${address}`} target="_blank" rel="noreferrer" title="Open SuiteDirectory in Blockscout">
                  {address}
                </a>
              </div>
              <span className="settings-locked-note"><Lock size={13} aria-hidden="true" /> Public testnet preview</span>
            </div>
          ))}
          <div id="suite-directory-options" hidden={suiteEditable && !suitePanelOpen}>
            {suiteEditable && (
              <p className="muted settings-field-help">
                Browse repositories from enabled Suites. New repositories use the first enabled Suite. Settings are saved in a browser cookie.
                </p>
            )}
            <ul className="settings-suite-list">
              {profile.suiteDirectories.map(({ name, address }) => (
                <li key={address} className="settings-suite-row">
                  <span>{name}</span>
                  <Switch
                    aria-label={name}
                    checked={!preferences.disabledOfficialSuites.includes(address)}
                    onCheckedChange={(enabled) => toggleOfficialSuite(address, enabled)}
                    disabled={!suiteEditable || saving}
                  />
                </li>
              ))}
            </ul>
            {!profile.suiteDirectories.length && <p className="muted settings-field-help">No official SuiteDirectory is configured for this profile.</p>}
            {suiteEditable && (
              <>
                {preferences.customSuites.map(({ id, name, address, enabled }) => {
                  const displayName = customSuiteDisplayName(id, name);
                  return (
                    <fieldset key={id} className="settings-custom-suite" disabled={saving}>
                      <legend>{displayName}</legend>
                      <label>
                        Name <span className="muted">(max {MAX_SUITE_NAME_LENGTH} characters)</span>
                        <input
                          className="field"
                          placeholder={`User ${id}`}
                          value={name}
                          onChange={(event) => {
                            const { value } = event.currentTarget;
                            const composing = (event.nativeEvent as InputEvent).isComposing;
                            editSuite(id, { name: composing ? value : limitSuiteName(value) });
                          }}
                          onCompositionEnd={(event) => editSuite(id, { name: limitSuiteName(event.currentTarget.value) })}
                        />
                      </label>
                      <label>
                        Address
                        <input
                          className="field mono"
                          value={address}
                          onChange={(event) => editSuite(id, { address: event.target.value })}
                          placeholder="0x..."
                          spellCheck={false}
                          autoComplete="off"
                        />
                      </label>
                      <div className="settings-custom-suite-actions">
                        <button type="button" onClick={() => removeSuite(id)} aria-label={`Remove ${displayName}`}>
                          <Trash2 size={14} /> Remove
                        </button>
                        <Switch
                          aria-label={`Enable ${displayName}`}
                          checked={enabled}
                          onCheckedChange={(checked) => editSuite(id, { enabled: checked })}
                          disabled={saving}
                        />
                      </div>
                    </fieldset>
                  );
                })}
                <div className="settings-actions">
                  <button type="button" onClick={addSuite} disabled={saving}>
                    <Plus size={14} /> Add SuiteDirectory
                  </button>
                </div>
                <div className="settings-actions">
                  <button type="submit" className="primary" disabled={saving}>
                    {saving ? <LoaderCircle className="suite-alert-spinner" size={14} /> : <Save size={14} />}
                    {saving ? "Verifying…" : "Save settings"}
                  </button>
                  <button type="button" onClick={() => updatePreferences(defaultSuitePreferences())} disabled={saving}>
                    <RotateCcw size={14} /> Restore defaults
                  </button>
                  {saved && <span className="success-message" role="status"><CheckCircle2 size={14} /> Suite settings saved</span>}
                </div>
                {saveError && <div className="error settings-save-error" role="alert">{saveError}</div>}
              </>
            )}
          </div>
        </form>
      </section>

      <section className="settings-wallet-section" aria-labelledby="testnet-wallets-title">
        <div className="section-heading">
          <div>
            <h2 id="testnet-wallets-title">Testnet wallets</h2>
            <p>Known development accounts for the active profile.</p>
          </div>
        </div>

        <div className="card settings-wallet-card">
          <div className="settings-wallets-scroll">
            <table className="settings-wallet-table">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Injective</th>
                  <th>EVM</th>
                </tr>
              </thead>
              <tbody>
                {TESTNET_WALLETS.map((wallet) => (
                  <tr key={wallet.inj}>
                    <td>{wallet.label}</td>
                    <td className="mono"><Link to={`/${wallet.inj}`}>{wallet.inj}</Link></td>
                    <td className="mono muted">{wallet.evm}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        <a className="settings-external-link" href={profile.evmExplorer} target="_blank" rel="noreferrer">
          Open Blockscout <ExternalLink size={13} />
        </a>
      </section>
    </div>
  );
}
