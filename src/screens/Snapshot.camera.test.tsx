import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import Snapshot from './Snapshot';

const session = vi.hoisted(() => ({ user: 'one' }));
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: session.user } }) }));
vi.mock('../contexts/ClawbotChannelContext', () => ({ useClawbotChannel: () => ({ isPaired: false }) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../constants', () => ({ IMAGES: { MUG_SNAPSHOT: 'fixture' } }));

// Drive Snapshot and its real useCamera hook together. Only the browser's
// hardware and encoding APIs are simulated.
describe('Snapshot camera lifecycle', () => {
  const page = () => <MemoryRouter><Snapshot /></MemoryRouter>;
  const getUserMedia = vi.fn();
  const play = vi.fn();
  const create = vi.fn();
  const revoke = vi.fn();
  const makeStream = () => {
    const stop = vi.fn();
    const stream = new MediaStream();
    Object.defineProperty(stream, 'getTracks', { value: () => [{ stop }] });
    return { stream, stop };
  };

  beforeEach(() => {
    session.user = 'one';
    vi.resetAllMocks();
    vi.stubGlobal('navigator', Object.create(navigator, { mediaDevices: { value: { getUserMedia } } }));
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(play.mockResolvedValue(undefined));
    vi.spyOn(URL, 'createObjectURL').mockImplementation(create.mockReturnValue('blob:fixture'));
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(revoke);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('attaches a preview before it can play, switches cameras, and starts exactly once on retake', async () => {
    const back = makeStream();
    const front = makeStream();
    const retake = makeStream();
    getUserMedia.mockResolvedValueOnce(back.stream).mockResolvedValueOnce(front.stream)
      .mockResolvedValueOnce(retake.stream).mockImplementation(() => new Promise(() => {}));
    const view = render(page());
    expect(view.container.querySelector('video')).not.toBeNull();
    await screen.findByText('snapshot.realTime');
    view.rerender(page());
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(getUserMedia).toHaveBeenCalledWith(expect.objectContaining({ video: expect.objectContaining({ facingMode: 'environment' }) }));
    fireEvent.click(screen.getByRole('button', { name: 'snapshot.switchCamera' }));
    await waitFor(() => expect(play).toHaveBeenCalledTimes(2));
    expect(back.stop).toHaveBeenCalledTimes(1);
    expect(getUserMedia).toHaveBeenLastCalledWith(expect.objectContaining({ video: expect.objectContaining({ facingMode: 'user' }) }));
    const file = new File(['pixels'], 'camera.png', { type: 'image/png' });
    fireEvent.change(view.container.querySelector('input')!, { target: { files: [file] } });
    expect(front.stop).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText('snapshot.confirmAnalysis'));
    expect(revoke).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('snapshot.retake'));
    await screen.findByText('snapshot.realTime');
    expect(getUserMedia).toHaveBeenCalledTimes(3);
    expect(revoke).toHaveBeenCalledWith('blob:fixture');
    view.unmount();
    expect(retake.stop).toHaveBeenCalledTimes(1);
    expect(revoke).toHaveBeenCalledTimes(1);
  });

  it('stops a late camera grant after an account change and releases the imported photo on exit', async () => {
    let grant!: () => void;
    const late = makeStream();
    const current = makeStream();
    getUserMedia.mockImplementationOnce(() => new Promise(resolve => { grant = () => resolve(late.stream); }))
      .mockResolvedValueOnce(current.stream).mockImplementation(() => new Promise(() => {}));
    const view = render(page());
    session.user = 'two';
    view.rerender(page());
    await act(async () => grant());
    expect(late.stop).toHaveBeenCalledTimes(1);
    expect(play).toHaveBeenCalledTimes(1);
    expect(current.stop).not.toHaveBeenCalled();
    fireEvent.change(view.container.querySelector('input')!, { target: { files: [new File(['p'], 'a.jpg')] } });
    view.unmount();
    expect(current.stop).toHaveBeenCalledTimes(1);
    expect(revoke).toHaveBeenCalledWith('blob:fixture');
  });

  it('encodes one JPEG for a double click and revokes the object URL on exit', async () => {
    const camera = makeStream();
    getUserMedia.mockResolvedValueOnce(camera.stream);
    const drawImage = vi.fn();
    const jpeg = new Blob(['frame'], { type: 'image/jpeg' });
    let finish!: () => void;
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
    const preview = vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL');
    const encode = vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(callback => {
      finish = () => callback(jpeg);
    });
    const view = render(page());
    await screen.findByText('snapshot.realTime');
    const button = screen.getByTestId('snapshot-capture-button');
    fireEvent.click(button);
    fireEvent.click(button);
    expect(encode).toHaveBeenCalledTimes(1);
    expect(encode).toHaveBeenCalledWith(expect.any(Function), 'image/jpeg', 0.9);
    expect(drawImage).toHaveBeenCalledTimes(1);
    expect(preview).not.toHaveBeenCalled();
    await act(async () => finish());
    expect(create).toHaveBeenCalledWith(jpeg);
    expect(camera.stop).toHaveBeenCalledTimes(1);
    expect(screen.getByAltText('Captured')).toHaveAttribute('src', 'blob:fixture');
    view.unmount();
    expect(revoke).toHaveBeenCalledTimes(1);
  });

  it.each(['file', 'exit'])('discards a late JPEG after %s', async next => {
    const camera = makeStream();
    getUserMedia.mockResolvedValueOnce(camera.stream);
    const drawImage = vi.fn();
    let finish!: () => void;
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
    const encodePreview = vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/jpeg;base64,AAAA');
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(callback => {
      finish = () => callback(new Blob(['jpeg'], { type: 'image/jpeg' }));
    });
    const view = render(page());
    await screen.findByText('snapshot.realTime');
    fireEvent.click(screen.getByTestId('snapshot-capture-button'));
    expect(drawImage).toHaveBeenCalledTimes(1);
    expect(encodePreview).not.toHaveBeenCalled();
    if (next === 'exit') view.unmount();
    else {
      const selected = new File(['file'], 'new.png', { type: 'image/png' });
      fireEvent.change(view.container.querySelector('input')!, { target: { files: [selected] } });
      expect(create).toHaveBeenCalledWith(selected);
    }
    await act(async () => finish());
    expect(create).toHaveBeenCalledTimes(next === 'exit' ? 0 : 1);
    expect(camera.stop).toHaveBeenCalledTimes(1);
  });

  it('releases the hardware if the preview cannot play', async () => {
    const camera = makeStream();
    getUserMedia.mockResolvedValueOnce(camera.stream).mockImplementation(() => new Promise(() => {}));
    play.mockRejectedValueOnce(new Error('playback failed'));
    const view = render(page());
    await screen.findByText('snapshot.demo');
    expect(play).toHaveBeenCalledTimes(1);
    expect(camera.stop).toHaveBeenCalledTimes(1);
    expect(view.container.querySelector('video')).toBeNull();
    expect(screen.getByTestId('snapshot-upload-button')).toBeEnabled();
  });
});
