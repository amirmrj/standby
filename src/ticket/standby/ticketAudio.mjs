// One stereo mix from Standby.mp4. Only forward 1x playback has sound.
export function createTicketAudio(wav) {
  let context, gain, decoded, active, muted=false, revision=0

  // Invoke directly from a user gesture, before awaiting any quote checks.
  function unlock() {
    if (!window.AudioContext) return
    if (!context) {
      context=new AudioContext()
      gain=context.createGain()
      gain.gain.value=muted ? 0 : 1
      gain.connect(context.destination)
      decoded=context.decodeAudioData(wav.slice(0)).catch(()=>null)
    }
    if (context.state!=='running') {
      decoded=Promise.all([decoded,context.resume()]).then(([buffer])=>buffer).catch(()=>null)
    }
  }

  function setMuted(value) {
    muted=value
    if (gain) gain.gain.setTargetAtTime(muted ? 0 : 1,context.currentTime,.003)
  }

  function stop() {
    revision++
    active?.stop()
    active=null
  }

  function play(from,to) {
    stop()
    if (to<=from) return 0
    // The video holds Rive frame 112 for 42 extra frames. The approval
    // chime starts four frames before the hold ends. Keep that lead-in.
    const issue=to>112
    const lead=issue && from===112 ? 4 : 0
    const offset=(from+(issue ? 42 : 0)-lead)/60
    const end=issue ? 396/60 : 150/60
    if (decoded) {
      const id=revision, start=performance.now()
      decoded.then(buffer=>{
        if (id!==revision || !buffer || context.state!=='running') return
        const at=offset+(performance.now()-start)/1000
        if (at>=end) return
        active=context.createBufferSource()
        active.buffer=buffer
        active.connect(gain)
        active.start(0,at,end-at)
      })
    }
    return lead*1000/60
  }

  function dispose() {
    stop()
    context?.close()
  }
  return {unlock,play,stop,setMuted,dispose}
}
