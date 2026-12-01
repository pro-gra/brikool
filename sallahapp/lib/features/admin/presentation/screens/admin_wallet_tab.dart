import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:cloud_functions/cloud_functions.dart';
import 'package:flutter/material.dart';
import '../../../../models/technician_profile.dart';
import '../../../../core/services/firestore_service.dart';

class AdminWalletTab extends StatefulWidget {
  const AdminWalletTab({super.key, required this.fs});
  final FirestoreService fs;

  @override
  State<AdminWalletTab> createState() => _AdminWalletTabState();
}

class _AdminWalletTabState extends State<AdminWalletTab> {
  final _search = TextEditingController();
  final _minimum = TextEditingController(text: '50');
  bool _savingSettings = false;
  String _filter = '';

  @override
  void initState() {
    super.initState();
    FirebaseFirestore.instance.collection('wallet_settings').doc('default').get().then((snap) {
      if (!mounted || !snap.exists) return;
      final value = snap.data()?['minimumBalanceMAD'];
      if (value is num) _minimum.text = value.toString();
    });
  }

  @override
  void dispose() {
    _search.dispose();
    _minimum.dispose();
    super.dispose();
  }

  Future<void> _saveMinimum() async {
    final value = double.tryParse(_minimum.text.trim());
    if (value == null || value < 0 || value > 10000) {
      _message('Entrez un seuil valide.');
      return;
    }
    setState(() => _savingSettings = true);
    try {
      await FirebaseFunctions.instanceFor(region: 'europe-west1')
          .httpsCallable('adminUpdateWalletSettings')
          .call({'minimumBalanceMAD': value});
      _message('Seuil minimum mis à jour.');
    } catch (e) {
      _message('Erreur: $e');
    } finally {
      if (mounted) setState(() => _savingSettings = false);
    }
  }

  Future<void> _adjust(TechnicianProfile tech, String direction) async {
    final amount = TextEditingController();
    final note = TextEditingController();
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text(direction == 'credit' ? 'Ajouter au portefeuille' : 'Déduire du portefeuille'),
        content: Column(mainAxisSize: MainAxisSize.min, children: [
          Text('Technicien: ${tech.fullName}'),
          const SizedBox(height: 12),
          TextField(controller: amount, keyboardType: const TextInputType.numberWithOptions(decimal: true),
            decoration: const InputDecoration(labelText: 'Montant (MAD)')),
          TextField(controller: note, maxLines: 2, decoration: const InputDecoration(labelText: 'Motif obligatoire')),
        ]),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('Annuler')),
          FilledButton(onPressed: () => Navigator.pop(ctx, true), child: const Text('Confirmer')),
        ],
      ),
    );
    if (ok != true) return;
    final value = double.tryParse(amount.text.trim());
    if (value == null || value <= 0 || note.text.trim().isEmpty) {
      _message('Montant et motif valides obligatoires.');
      return;
    }
    try {
      await FirebaseFunctions.instanceFor(region: 'europe-west1')
          .httpsCallable('adminAdjustTechnicianWallet')
          .call({'techId': tech.techId, 'direction': direction, 'amountMAD': value, 'note': note.text.trim()});
      _message('Portefeuille mis à jour.');
    } catch (e) {
      _message('Erreur: $e');
    }
  }

  Future<void> _review(String id, String decision) async {
    try {
      await FirebaseFunctions.instanceFor(region: 'europe-west1')
          .httpsCallable('adminReviewWalletDeposit')
          .call({'transactionId': id, 'decision': decision});
      _message(decision == 'approve' ? 'Recharge validée.' : 'Demande rejetée.');
    } catch (e) {
      _message('Erreur: $e');
    }
  }

  void _message(String value) {
    if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(value)));
  }

  @override
  Widget build(BuildContext context) {
    return ListView(padding: const EdgeInsets.all(20), children: [
      const Text('Wallet management', style: TextStyle(fontSize: 24, fontWeight: FontWeight.w800)),
      const SizedBox(height: 5),
      const Text('Soldes techniciens, recharges et ajustements administrateur',
        style: TextStyle(color: Color(0xFF718078))),
      const SizedBox(height: 18),
      Card(child: Padding(padding: const EdgeInsets.all(16), child: Column(
        crossAxisAlignment: CrossAxisAlignment.start, children: [
          const Text('Règles du portefeuille', style: TextStyle(fontWeight: FontWeight.w800)),
          const SizedBox(height: 8),
          TextField(controller: _minimum, keyboardType: const TextInputType.numberWithOptions(decimal: true),
            decoration: const InputDecoration(labelText: 'Solde minimum pour passer en ligne (MAD)')),
          const SizedBox(height: 10),
          Align(alignment: Alignment.centerRight, child: FilledButton(
            onPressed: _savingSettings ? null : _saveMinimum,
            child: _savingSettings ? const SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2))
              : const Text('Enregistrer le seuil'))),
          const Text('Commission: désactivée tant que le pourcentage n’est pas défini.',
            style: TextStyle(fontSize: 12, color: Color(0xFF718078))),
        ],
      ))),
      const SizedBox(height: 18),
      const Text('Demandes de recharge à valider', style: TextStyle(fontSize: 17, fontWeight: FontWeight.w800)),
      const SizedBox(height: 8),
      StreamBuilder<QuerySnapshot<Map<String, dynamic>>>(
        stream: FirebaseFirestore.instance.collection('wallet_transactions')
          .where('type', isEqualTo: 'deposit_request').snapshots(),
        builder: (context, snap) {
          if (snap.hasError) return Text('Erreur: ${snap.error}');
          final docs = (snap.data?.docs ?? []).where((d) => d.data()['status'] == 'pending').toList();
          if (docs.isEmpty) return const Padding(padding: EdgeInsets.all(12),
            child: Text('Aucune demande en attente.', style: TextStyle(color: Color(0xFF718078))));
          return Column(children: docs.map((doc) {
            final d = doc.data();
            return Card(child: ListTile(
              title: Text('${d['amountMAD'] ?? 0} MAD • ${d['method'] ?? ''}'),
              subtitle: Text('Technicien: ${d['techId'] ?? ''}\nRéférence: ${d['reference'] ?? '—'}'),
              isThreeLine: true,
              trailing: Wrap(spacing: 4, children: [
                IconButton(tooltip: 'Valider', icon: const Icon(Icons.check_circle, color: Colors.green),
                  onPressed: () => _review(doc.id, 'approve')),
                IconButton(tooltip: 'Rejeter', icon: const Icon(Icons.cancel, color: Colors.red),
                  onPressed: () => _review(doc.id, 'reject')),
              ]),
            ));
          }).toList());
        },
      ),
      const SizedBox(height: 18),
      const Text('Portefeuilles techniciens', style: TextStyle(fontSize: 17, fontWeight: FontWeight.w800)),
      const SizedBox(height: 8),
      TextField(controller: _search, onChanged: (v) => setState(() => _filter = v.trim().toLowerCase()),
        decoration: const InputDecoration(prefixIcon: Icon(Icons.search), hintText: 'Rechercher un technicien')),
      const SizedBox(height: 8),
      StreamBuilder<List<TechnicianProfile>>(
        stream: widget.fs.streamAllTechnicians(),
        builder: (context, snap) {
          if (snap.hasError) return Text('Erreur: ${snap.error}');
          if (!snap.hasData) return const Center(child: CircularProgressIndicator());
          final techs = snap.data!.where((t) =>
            t.fullName.toLowerCase().contains(_filter) || t.phone.toLowerCase().contains(_filter)).toList();
          if (techs.isEmpty) return const Text('Aucun technicien trouvé.');
          return Column(children: techs.map((tech) => Card(
            child: Padding(padding: const EdgeInsets.all(12), child: Column(children: [
              Row(children: [
                Expanded(child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Text(tech.fullName.isEmpty ? 'Technicien ${tech.techId.substring(0, tech.techId.length > 7 ? 7 : tech.techId.length)}' : tech.fullName,
                    style: const TextStyle(fontWeight: FontWeight.w700)),
                  Text(tech.phone, style: const TextStyle(fontSize: 12, color: Color(0xFF718078))),
                ])),
                Text('${tech.walletBalance.toStringAsFixed(2)} MAD',
                  style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w800)),
              ]),
              const SizedBox(height: 8),
              Row(children: [
                Expanded(child: OutlinedButton.icon(
                  onPressed: () => _adjust(tech, 'credit'),
                  icon: const Icon(Icons.add, size: 16), label: const Text('Ajouter'))),
                const SizedBox(width: 8),
                Expanded(child: OutlinedButton.icon(
                  onPressed: () => _adjust(tech, 'debit'),
                  icon: const Icon(Icons.remove, size: 16), label: const Text('Déduire'))),
              ]),
            ])),
          )).toList());
        },
      ),
    ]);
  }
}
